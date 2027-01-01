//! Aynı ağdaki iki beraber.exe arasındaki boru. Belgeyi bilmez, sayfanın verdiği baytları TLS'li bir
//! WebSocket üzerinden taşır. Sertifika burada üretilir, parmak izi davet kodunun içindedir.
use std::collections::HashMap;
use std::io;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4, TcpListener, TcpStream, ToSocketAddrs, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, verify_tls12_signature, verify_tls13_signature};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use rustls::{ClientConfig, ClientConnection, DigitallySignedStruct, ServerConfig, ServerConnection, SignatureScheme, StreamOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tungstenite::handshake::server::{Request, Response};
use tungstenite::protocol::frame::coding::CloseCode;
use tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tungstenite::{Message, WebSocket};

use crate::slots::Slots;
use crate::vault::Vault;

const PREFIX: &str = "beraber1:";
const SAVED: &str = "_paylasim";
/// Sayfa iletileri 1 MB'lık parçalara böler.
const MESSAGE_LIMIT: usize = 2 << 20;
/// Bir adresten bir dakikada bu kadar yanlış denemeden sonrası dinlenmez.
const FAILURES: u32 = 10;
const STOPPED: &str = "durduruldu";
/// Konuk yeri kalmadı.
const FULL: &str = "dolu";
/// Konuğun gönderdiği kabul edilmedi, sayfası bunu gösterir.
const REJECTED: &str = "reddedildi";

type Emit = Arc<dyn Fn(Value) + Send + Sync>;
/// `Err` bağlantıyı o nedenle kapatır. Yalnızca "durduruldu" alan katılan yeniden denemez.
type Outbox = Sender<Result<Vec<u8>, &'static str>>;

#[derive(Clone)]
struct Grant {
    token: [u8; 16],
    room: String,
    write: bool,
}

struct Peer {
    /// Paylaşana bağlananlarda belge, katılanda boş.
    room: String,
    outbox: Outbox,
}

#[derive(Default)]
struct State {
    grants: Vec<Grant>,
    peers: HashMap<String, Peer>,
    failures: HashMap<IpAddr, (u32, Instant)>,
}

struct Server {
    port: u16,
    stop: Arc<AtomicBool>,
    thread: std::thread::JoinHandle<()>,
}

pub struct Hub {
    vault: Arc<Vault>,
    emit: Emit,
    state: Arc<Mutex<State>>,
    server: Option<Server>,
    /// Durdurulup yeniden açılınca aynı port ve sertifika kullanılır.
    port: u16,
    certificate: Vec<u8>,
    key: Vec<u8>,
}

fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).expect("rastgele sayı üretilemedi");
    bytes
}

// aws-lc sağlayıcısı derlemek için ek araç ister; uçlar aynı program olduğundan ring yeter.
#[allow(deprecated)]
fn provider() -> Arc<CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

impl Hub {
    /// Daha önce "Paylaş"a basılmış ve durdurulmamışsa dinleme kaldığı yerden sürer.
    pub fn new(vault: Arc<Vault>, emit: Emit) -> Hub {
        let mut hub = Hub { vault, emit, state: Arc::default(), server: None, port: 0, certificate: Vec::new(), key: Vec::new() };
        let saved: Value = hub.vault.get(SAVED).and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default();
        let bytes = |value: &Value| value.as_str().and_then(|text| STANDARD.decode(text).ok()).unwrap_or_default();
        let grants: Vec<Grant> = saved["grants"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|grant| {
                Some(Grant {
                    token: bytes(&grant["token"]).try_into().ok()?,
                    room: grant["room"].as_str()?.to_owned(),
                    write: grant["write"].as_bool()?,
                })
            })
            .collect();
        (hub.certificate, hub.key) = (bytes(&saved["cert"]), bytes(&saved["key"]));
        hub.port = saved["port"].as_u64().unwrap_or(0) as u16;
        if !grants.is_empty() {
            hub.state.lock().unwrap().grants = grants;
            // Açılamazsa bir sonraki "Paylaş" yeniden dener.
            let _ = hub.listen(hub.port);
        }
        hub
    }

    pub fn rooms(&self) -> Vec<String> {
        let mut rooms: Vec<String> = self.state.lock().unwrap().grants.iter().map(|grant| grant.room.clone()).collect();
        rooms.sort();
        rooms.dedup();
        rooms
    }

    fn save(&self) {
        let grants: Vec<Value> = self
            .state
            .lock()
            .unwrap()
            .grants
            .iter()
            .map(|grant| json!({ "token": STANDARD.encode(grant.token), "room": grant.room, "write": grant.write }))
            .collect();
        // Paylaşım kalmasa da sertifika durur: yeni davetle gelen konuk aynı kopyasına döner.
        let saved = (!self.certificate.is_empty()).then(|| {
            json!({ "cert": STANDARD.encode(&self.certificate), "key": STANDARD.encode(&self.key), "port": self.port, "grants": grants }).to_string()
        });
        let _ = self.vault.put(SAVED, saved.as_deref());
    }

    /// Davet kodunu döndürür.
    pub fn share(&mut self, room: &str, write: bool) -> Result<String, String> {
        let failed = |error: &dyn std::fmt::Display| format!("share-failed: {error}");
        if self.certificate.is_empty() {
            let made = rcgen::generate_simple_self_signed(vec!["beraber".to_owned()]).map_err(|error| failed(&error))?;
            self.certificate = made.cert.der().to_vec();
            self.key = made.signing_key.serialize_der();
        }
        if self.server.is_none() {
            self.listen(self.port).map_err(|error| failed(&error))?;
        }
        let token = {
            let mut state = self.state.lock().unwrap();
            match state.grants.iter().find(|grant| grant.room == room && grant.write == write) {
                Some(grant) => grant.token,
                None => {
                    let token = random();
                    state.grants.push(Grant { token, room: room.to_owned(), write });
                    token
                }
            }
        };
        self.save();
        let port = self.server.as_ref().map_or(0, |server| server.port);
        Ok(invitation(&addresses(), port, &Sha256::digest(&self.certificate).into(), &token))
    }

    /// Belgeye bağlı herkesi keser, kodlarını geçersiz kılar. Paylaşılan belge kalmadıysa port kapanır.
    pub fn stop(&mut self, room: &str) {
        let empty = {
            let mut state = self.state.lock().unwrap();
            state.grants.retain(|grant| grant.room != room);
            state.peers.retain(|_, peer| {
                let keep = peer.room != room;
                if !keep {
                    let _ = peer.outbox.send(Err(STOPPED));
                }
                keep
            });
            state.grants.is_empty()
        };
        if empty && let Some(server) = self.server.take() {
            server.stop.store(true, Ordering::Relaxed);
            let _ = server.thread.join();
        }
        self.save();
    }

    pub fn send(&self, id: &str, data: Vec<u8>) {
        if let Some(peer) = self.state.lock().unwrap().peers.get(id) {
            let _ = peer.outbox.send(Ok(data));
        }
    }

    pub fn leave(&self, id: &str, rejected: bool) {
        if let Some(peer) = self.state.lock().unwrap().peers.remove(id) {
            let _ = peer.outbox.send(Err(if rejected { REJECTED } else { "" }));
        }
    }

    /// Sayfa yeniden yüklenince eski bağlantıların karşılığı kalmaz.
    pub fn reset(&self) {
        for (_, peer) in self.state.lock().unwrap().peers.drain() {
            let _ = peer.outbox.send(Err(""));
        }
    }

    fn listen(&mut self, port: u16) -> io::Result<()> {
        let key = PrivateKeyDer::try_from(self.key.clone()).map_err(io::Error::other)?;
        let config = ServerConfig::builder_with_provider(provider())
            .with_safe_default_protocol_versions()
            .map_err(io::Error::other)?
            .with_no_client_auth()
            .with_single_cert(vec![CertificateDer::from(self.certificate.clone())], key)
            .map_err(io::Error::other)?;
        let config = Arc::new(config);
        let listener = TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)).or_else(|_| TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0)))?;
        listener.set_nonblocking(true)?;
        let port = listener.local_addr()?.port();
        let stop = Arc::new(AtomicBool::new(false));
        let (stopped, state, emit) = (stop.clone(), self.state.clone(), self.emit.clone());
        let thread = std::thread::spawn(move || {
            let slots = Arc::new(Mutex::new(Slots::default()));
            let mut next = 0u64;
            while !stopped.load(Ordering::Relaxed) {
                slots.lock().unwrap().expire(Instant::now());
                let Ok((tcp, from)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(100));
                    continue;
                };
                if blocked(&state, from.ip()) {
                    continue;
                }
                let Ok(handle) = tcp.try_clone() else { continue };
                let Some(slot) = slots.lock().unwrap().take(from.ip(), handle, Instant::now()) else { continue };
                next += 1;
                let (id, config, state, emit, slots) = (format!("g{next}-{port}"), config.clone(), state.clone(), emit.clone(), slots.clone());
                std::thread::spawn(move || {
                    let admit = || slots.lock().unwrap().admit(slot);
                    if serve(tcp, &id, config, &state, &emit, &admit).is_none() {
                        let mut state = state.lock().unwrap();
                        let entry = state.failures.entry(from.ip()).or_insert((0, Instant::now()));
                        entry.0 += 1;
                    }
                    slots.lock().unwrap().release(slot);
                });
            }
        });
        self.port = port;
        self.server = Some(Server { port, stop, thread });
        Ok(())
    }

    /// Koddaki adresleri sırayla dener. Sonuç `open` ya da `fail` olayıyla bildirilir.
    pub fn join(&self, id: String, code: String) {
        let (state, emit) = (self.state.clone(), self.emit.clone());
        std::thread::spawn(move || {
            if let Err(reason) = enter(&id, &code, &state, &emit) {
                emit(json!({ "t": "fail", "id": id, "reason": reason }));
            }
        });
    }
}

fn blocked(state: &Mutex<State>, ip: IpAddr) -> bool {
    let mut state = state.lock().unwrap();
    state.failures.retain(|_, (_, since)| since.elapsed() < Duration::from_secs(60));
    state.failures.get(&ip).is_some_and(|(count, _)| *count >= FAILURES)
}

fn config() -> WebSocketConfig {
    WebSocketConfig::default().max_message_size(Some(MESSAGE_LIMIT)).max_frame_size(Some(MESSAGE_LIMIT))
}

fn timeouts(tcp: &TcpStream, read: Duration) -> io::Result<()> {
    tcp.set_read_timeout(Some(read))?;
    tcp.set_write_timeout(Some(Duration::from_secs(30)))
}

/// `None` yanlış bir deneme demektir: el sıkışma ya da anahtar tutmadı.
fn serve(
    tcp: TcpStream,
    id: &str,
    config_tls: Arc<ServerConfig>,
    state: &Mutex<State>,
    emit: &Emit,
    admit: &dyn Fn() -> bool,
) -> Option<()> {
    tcp.set_nonblocking(false).ok()?;
    timeouts(&tcp, Duration::from_secs(5)).ok()?;
    let stream = StreamOwned::new(ServerConnection::new(config_tls).ok()?, tcp);
    // Tarayıcılar her zaman `Origin` yollar; hiçbir web sayfası buraya bağlanamaz. Alan adıyla da gelinemez.
    #[allow(clippy::result_large_err)]
    let check = |request: &Request, response: Response| {
        let host = request.headers().get("host").and_then(|host| host.to_str().ok());
        let literal = host.is_some_and(|host| host.parse::<SocketAddr>().is_ok());
        if request.headers().contains_key("origin") || !literal {
            return Err(Response::builder().status(403).body(None).unwrap());
        }
        Ok(response)
    };
    let mut socket = tungstenite::accept_hdr_with_config(stream, check, Some(config())).ok()?;
    let Ok(Message::Binary(token)) = socket.read() else { return None };
    let (sender, receiver) = channel();
    let (grant, outbox) = {
        let mut state = state.lock().unwrap();
        // Süre farkından anahtar sezilmesin diye özetleri karşılaştırılır.
        let given = Sha256::digest(&token);
        let Some(grant) = state.grants.iter().find(|grant| Sha256::digest(grant.token) == given).cloned() else {
            drop(state);
            let _ = socket.close(Some(CloseFrame { code: CloseCode::Policy, reason: "anahtar".into() }));
            let _ = socket.flush();
            return None;
        };
        // Konuk yerleri doluysa bu yanlış bir deneme sayılmaz.
        if !admit() {
            drop(state);
            let _ = socket.close(Some(CloseFrame { code: CloseCode::Again, reason: FULL.into() }));
            let _ = socket.flush();
            return Some(());
        }
        state.peers.insert(id.to_owned(), Peer { room: grant.room.clone(), outbox: sender.clone() });
        (grant, sender)
    };
    let hello = json!({ "room": grant.room, "write": grant.write }).to_string();
    if socket.send(Message::text(hello)).is_ok() && timeouts(&socket.get_ref().sock, Duration::from_millis(20)).is_ok() {
        emit(json!({ "t": "guest", "id": id, "room": grant.room, "write": grant.write }));
        let reason = pump(socket, id, receiver, emit);
        emit(json!({ "t": "gone", "id": id, "reason": reason }));
    }
    drop(outbox);
    state.lock().unwrap().peers.remove(id);
    Some(())
}

/// Bağlantı kapanana kadar iki yöne taşır. Karşı tarafın söylediği kapanış nedenini döndürür.
fn pump<S: io::Read + io::Write>(mut socket: WebSocket<S>, id: &str, outbox: Receiver<Result<Vec<u8>, &'static str>>, emit: &Emit) -> String {
    let (mut heard, mut pinged) = (Instant::now(), Instant::now());
    loop {
        while let Ok(out) = outbox.try_recv() {
            let data = match out {
                Ok(data) => data,
                Err(reason) => {
                    let _ = socket.close(Some(CloseFrame { code: CloseCode::Normal, reason: reason.into() }));
                    let _ = socket.flush();
                    return String::new();
                }
            };
            if socket.send(Message::binary(data)).is_err() {
                return String::new();
            }
        }
        if pinged.elapsed() > Duration::from_secs(10) {
            pinged = Instant::now();
            if socket.send(Message::Ping(Vec::new().into())).is_err() {
                return String::new();
            }
        }
        match socket.read() {
            Ok(message) => {
                heard = Instant::now();
                match message {
                    Message::Binary(data) => emit(json!({ "t": "data", "id": id, "data": STANDARD.encode(&data) })),
                    Message::Close(frame) => {
                        let _ = socket.flush();
                        return frame.map(|frame| frame.reason.to_string()).unwrap_or_default();
                    }
                    _ => {}
                }
            }
            Err(tungstenite::Error::Io(error)) if matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => {
                if heard.elapsed() > Duration::from_secs(40) {
                    return String::new();
                }
            }
            Err(_) => return String::new(),
        }
    }
}

/// Yalnızca parmak izi tutan sertifikayı kabul eder; imzalar ayrıca denetlenir ki anahtarı olmayan taklit edemesin.
#[derive(Debug)]
struct Pinned([u8; 32], Arc<CryptoProvider>, Arc<AtomicBool>);

impl ServerCertVerifier for Pinned {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if <[u8; 32]>::from(Sha256::digest(end_entity)) == self.0 {
            return Ok(ServerCertVerified::assertion());
        }
        self.2.store(true, Ordering::Relaxed);
        Err(rustls::Error::General("parmak izi tutmuyor".into()))
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(message, cert, dss, &self.1.signature_verification_algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, dss, &self.1.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.1.signature_verification_algorithms.supported_schemes()
    }
}

fn enter(id: &str, code: &str, state: &Mutex<State>, emit: &Emit) -> Result<(), &'static str> {
    let (addresses, fingerprint, token) =
        parse(code).ok_or("code-invalid")?;
    let mut refused = false;
    let found = addresses.iter().find_map(|address| {
        TcpStream::connect_timeout(&SocketAddr::V4(*address), Duration::from_secs(4))
            .inspect_err(|error| refused |= error.kind() == io::ErrorKind::ConnectionRefused)
            .ok()
            .map(|tcp| (*address, tcp))
    });
    let (address, tcp) = found.ok_or(if refused {
        "host-closed"
    } else {
        "unreachable"
    })?;
    let lost = "lost";
    let mismatch = Arc::new(AtomicBool::new(false));
    let provider = provider();
    let config_tls = ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .map_err(|_| lost)?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(Pinned(fingerprint, provider, mismatch.clone())))
        .with_no_client_auth();
    timeouts(&tcp, Duration::from_secs(5)).map_err(|_| lost)?;
    let name = ServerName::from(IpAddr::V4(*address.ip()));
    let stream = StreamOwned::new(ClientConnection::new(Arc::new(config_tls), name).map_err(|_| lost)?, tcp);
    let shaken = tungstenite::client::client_with_config(format!("wss://{address}/"), stream, Some(config()));
    let (mut socket, _) = shaken.map_err(|_| {
        if mismatch.load(Ordering::Relaxed) {
            "mismatch"
        } else {
            lost
        }
    })?;
    socket.send(Message::binary(token.to_vec())).map_err(|_| lost)?;
    let hello: Value = match socket.read() {
        Ok(Message::Text(text)) => serde_json::from_str(&text).map_err(|_| lost)?,
        Ok(Message::Close(Some(frame))) if frame.reason.as_str() == FULL => return Err("host-full"),
        Ok(Message::Close(_)) => return Err("revoked"),
        _ => return Err(lost),
    };
    let (sender, receiver) = channel();
    state.lock().unwrap().peers.insert(id.to_owned(), Peer { room: String::new(), outbox: sender });
    timeouts(&socket.get_ref().sock, Duration::from_millis(20)).map_err(|_| lost)?;
    let host: String = fingerprint.iter().map(|byte| format!("{byte:02x}")).collect();
    emit(json!({ "t": "open", "id": id, "room": hello["room"], "write": hello["write"], "host": host }));
    let reason = pump(socket, id, receiver, emit);
    state.lock().unwrap().peers.remove(id);
    emit(json!({ "t": "gone", "id": id, "reason": reason }));
    Ok(())
}

/// Bu bilgisayarın yerel ağdaki adresleri, dışarı çıkan yolunki başta.
fn addresses() -> Vec<Ipv4Addr> {
    let mut found: Vec<Ipv4Addr> = Vec::new();
    // UDP'de `connect` paket göndermez, yalnızca hangi adresten çıkılacağını seçer.
    if let Ok(socket) = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
        && socket.connect((Ipv4Addr::new(10, 255, 255, 255), 9)).is_ok()
        && let Ok(SocketAddr::V4(local)) = socket.local_addr()
    {
        found.push(*local.ip());
    }
    let host = std::env::var("COMPUTERNAME").unwrap_or_default();
    for address in (host.as_str(), 0).to_socket_addrs().into_iter().flatten() {
        if let IpAddr::V4(ip) = address.ip() {
            found.push(ip);
        }
    }
    let mut unique = Vec::new();
    for ip in found {
        if !ip.is_loopback() && !ip.is_link_local() && !ip.is_unspecified() && !unique.contains(&ip) {
            unique.push(ip);
        }
    }
    unique.truncate(4);
    if unique.is_empty() {
        unique.push(Ipv4Addr::LOCALHOST);
    }
    unique
}

fn invitation(addresses: &[Ipv4Addr], port: u16, fingerprint: &[u8; 32], token: &[u8; 16]) -> String {
    let mut bytes = vec![addresses.len() as u8];
    for address in addresses {
        bytes.extend(address.octets());
    }
    bytes.extend(port.to_be_bytes());
    bytes.extend(fingerprint);
    bytes.extend(token);
    format!("{PREFIX}{}", URL_SAFE_NO_PAD.encode(bytes))
}

type Invitation = (Vec<SocketAddrV4>, [u8; 32], [u8; 16]);

fn parse(code: &str) -> Option<Invitation> {
    let code: String = code.split_whitespace().collect();
    let bytes = URL_SAFE_NO_PAD.decode(code.strip_prefix(PREFIX)?).ok()?;
    let (&count, rest) = bytes.split_first()?;
    let count = usize::from(count);
    if !(1..=4).contains(&count) || rest.len() != count * 4 + 2 + 32 + 16 {
        return None;
    }
    let (ips, rest) = rest.split_at(count * 4);
    let port = u16::from_be_bytes(rest[..2].try_into().ok()?);
    let addresses = ips.chunks(4).map(|ip| SocketAddrV4::new(Ipv4Addr::new(ip[0], ip[1], ip[2], ip[3]), port)).collect();
    Some((addresses, rest[2..34].try_into().ok()?, rest[34..].try_into().ok()?))
}

/// Port açmayan testler.
#[cfg(test)]
mod offline {
    use super::*;

    #[test]
    fn stopping_keeps_the_certificate_but_no_invitation() {
        let folder = std::env::temp_dir().join(format!("beraber-kimlik-{}", std::process::id()));
        let hub = || Hub::new(Arc::new(Vault::open(folder.clone()).unwrap()), Arc::new(|_| {}));
        let mut first = hub();
        (first.certificate, first.key, first.port) = (vec![1, 2, 3], vec![4, 5], 5000);
        first.state.lock().unwrap().grants.push(Grant { token: [7; 16], room: "oda12345".into(), write: true });
        first.stop("oda12345");
        let again = hub();
        assert_eq!((again.certificate.clone(), again.key.clone(), again.port), (vec![1, 2, 3], vec![4, 5], 5000));
        assert!(again.state.lock().unwrap().grants.is_empty());
        assert!(again.server.is_none());
        std::fs::remove_dir_all(folder).unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hub(name: &str) -> (Hub, Receiver<Value>) {
        let folder = std::env::temp_dir().join(format!("beraber-pay-{name}-{}", std::process::id()));
        let (sender, events) = channel();
        let emit: Emit = Arc::new(move |event| drop(sender.send(event)));
        (Hub::new(Arc::new(Vault::open(folder).unwrap()), emit), events)
    }

    fn next(events: &Receiver<Value>, kind: &str) -> Value {
        loop {
            let event = events.recv_timeout(Duration::from_secs(20)).expect(kind);
            if event["t"] == kind {
                return event;
            }
        }
    }

    #[test]
    fn invitation_carries_data_and_dies_when_sharing_stops() {
        let (mut host, at_host) = hub("ev");
        let (guest, at_guest) = hub("konuk");
        let code = host.share("oda12345", false).unwrap();
        guest.join("c1".into(), code.clone());
        let open = next(&at_guest, "open");
        assert_eq!((open["room"].as_str(), open["write"].as_bool()), (Some("oda12345"), Some(false)));
        let peer = next(&at_host, "guest")["id"].as_str().unwrap().to_owned();
        guest.send("c1", b"selam".to_vec());
        assert_eq!(next(&at_host, "data")["data"], STANDARD.encode("selam"));
        host.send(&peer, b"merhaba".to_vec());
        assert_eq!(next(&at_guest, "data")["data"], STANDARD.encode("merhaba"));

        // Parmak izi ya da anahtar bir bit oynarsa girilmez.
        let (addresses, fingerprint, token) = parse(&code).unwrap();
        let ips: Vec<Ipv4Addr> = addresses.iter().map(|address| *address.ip()).collect();
        let mut wrong = fingerprint;
        wrong[0] ^= 1;
        guest.join("c2".into(), invitation(&ips, addresses[0].port(), &wrong, &token));
        assert_eq!(next(&at_guest, "fail")["reason"], "mismatch");
        let mut other = token;
        other[0] ^= 1;
        guest.join("c3".into(), invitation(&ips, addresses[0].port(), &fingerprint, &other));
        assert_eq!(next(&at_guest, "fail")["reason"], "revoked");

        host.stop("oda12345");
        assert_eq!(next(&at_guest, "gone")["reason"], STOPPED);
        assert!(host.server.is_none());
        guest.join("c4".into(), code.clone());
        next(&at_guest, "fail");

        // Yeniden paylaşınca sertifika aynı kalır, eski kodun anahtarı geçmez.
        let again = host.share("oda12345", false).unwrap();
        assert_eq!(parse(&again).unwrap().1, fingerprint);
        assert_ne!(parse(&again).unwrap().2, token);
        guest.join("c5".into(), code);
        assert_eq!(next(&at_guest, "fail")["reason"], "revoked");
        host.stop("oda12345");
    }

    #[test]
    fn web_pages_cannot_connect() {
        let (mut host, _events) = hub("origin");
        let code = host.share("oda12345", true).unwrap();
        let (addresses, fingerprint, _) = parse(&code).unwrap();
        let provider = provider();
        let config = ClientConfig::builder_with_provider(provider.clone())
            .with_safe_default_protocol_versions()
            .unwrap()
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(Pinned(fingerprint, provider, Arc::default())))
            .with_no_client_auth();
        let tcp = TcpStream::connect(addresses[0]).unwrap();
        let name = ServerName::from(IpAddr::V4(*addresses[0].ip()));
        let stream = StreamOwned::new(ClientConnection::new(Arc::new(config), name).unwrap(), tcp);
        let mut request =
            tungstenite::client::IntoClientRequest::into_client_request(format!("wss://{}/", addresses[0])).unwrap();
        request.headers_mut().insert("origin", "https://example.com".parse().unwrap());
        assert!(tungstenite::client(request, stream).is_err());
    }
}
