//! Paylaşım portuna gelen bağlantıların yer hesabı. Anahtarını henüz göstermemiş olanlar gerçek
//! konukların yerini tutamaz.
use std::net::{IpAddr, Shutdown, TcpStream};
use std::time::{Duration, Instant};

/// Aynı anda bağlı konuk; anahtar bekleyenler için de ayrıca bu kadar yer var.
pub const CONNECTIONS: usize = 32;
pub const PER_ADDRESS: usize = 8;
/// Sınırı aşan bu kadar bağlantıya yalnız neden söylenir.
const SPARE: usize = 2;
/// El sıkışma ve anahtarın toplam süresi.
pub const HANDSHAKE: Duration = Duration::from_secs(10);

#[derive(Default)]
pub struct Slots {
    next: u64,
    taken: Vec<Slot>,
}

struct Slot {
    id: u64,
    ip: IpAddr,
    since: Instant,
    /// Adres sınırını aşan bağlantı kabul edilmez.
    over: bool,
    /// Anahtar bekleyen bağlantıyı kesmek için; konuk kabul edilince boşalır.
    pending: Option<TcpStream>,
}

impl Slots {
    /// Yer varsa numarasını verir. Bekleyenlerin yeri dolduysa en eskisi kesilir.
    pub fn take(&mut self, ip: IpAddr, stream: TcpStream, now: Instant) -> Option<u64> {
        let same = self.taken.iter().filter(|slot| slot.ip == ip).count();
        if same >= PER_ADDRESS + SPARE {
            return None;
        }
        if self.taken.iter().filter(|slot| slot.pending.is_some()).count() >= CONNECTIONS
            && let Some(oldest) = self.taken.iter().position(|slot| slot.pending.is_some())
        {
            cut(&self.taken.remove(oldest));
        }
        self.next += 1;
        self.taken.push(Slot { id: self.next, ip, since: now, over: same >= PER_ADDRESS, pending: Some(stream) });
        Some(self.next)
    }

    /// Anahtarı tutan bağlantı konuk olur.
    pub fn admit(&mut self, id: u64) -> bool {
        if self.taken.iter().filter(|slot| slot.pending.is_none()).count() >= CONNECTIONS {
            return false;
        }
        let Some(slot) = self.taken.iter_mut().find(|slot| slot.id == id && !slot.over) else { return false };
        slot.pending = None;
        true
    }

    pub fn release(&mut self, id: u64) {
        self.taken.retain(|slot| slot.id != id);
    }

    /// Süresinde anahtar göstermeyenler kesilir.
    pub fn expire(&mut self, now: Instant) {
        self.taken.retain(|slot| {
            let late = slot.pending.is_some() && now.saturating_duration_since(slot.since) > HANDSHAKE;
            if late {
                cut(slot);
            }
            !late
        });
    }
}

fn cut(slot: &Slot) {
    if let Some(stream) = &slot.pending {
        let _ = stream.shutdown(Shutdown::Both);
    }
}

#[cfg(test)]
mod tests {
    use std::io::Read;
    use std::net::{Ipv4Addr, TcpListener};

    use super::*;

    /// Yalnızca bu bilgisayardan erişilen bir çift.
    fn pair(listener: &TcpListener) -> (TcpStream, TcpStream) {
        let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        (client, listener.accept().unwrap().0)
    }

    fn closed(client: &mut TcpStream) -> bool {
        client.set_read_timeout(Some(Duration::from_millis(300))).unwrap();
        matches!(client.read(&mut [0]), Ok(0))
    }

    fn ip(last: u8) -> IpAddr {
        Ipv4Addr::new(192, 0, 2, last).into()
    }

    #[test]
    fn slow_connections_neither_pile_up_nor_keep_guests_out() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let (mut slots, mut clients, now) = (Slots::default(), Vec::new(), Instant::now());
        let mut served = Vec::new();
        let mut take = |slots: &mut Slots, ip: IpAddr, at: Instant| {
            let (client, server) = pair(&listener);
            clients.push(client);
            // Bağlantıyı yürüten iplik de ucu elinde tutar.
            served.push(server.try_clone().unwrap());
            slots.take(ip, server, at)
        };
        let mut mine = Vec::new();
        for _ in 0..PER_ADDRESS + SPARE {
            mine.push(take(&mut slots, ip(1), now).unwrap());
        }
        // Fazlası el sıkışıp nedenini öğrenir ama konuk olamaz.
        assert!(slots.admit(mine[0]));
        assert!(!slots.admit(mine[PER_ADDRESS]));
        assert!(take(&mut slots, ip(1), now).is_none());
        for n in 0..CONNECTIONS * 2 {
            assert!(take(&mut slots, ip(2 + (n / PER_ADDRESS) as u8), now).is_some());
        }
        let guest = take(&mut slots, ip(200), now).unwrap();
        assert!(slots.admit(guest));
        slots.expire(now + HANDSHAKE + Duration::from_secs(1));
        // Kabul edilmiş konuk süreden etkilenmez, bekleyenlerin hepsi kesilir.
        let last = clients.len() - 1;
        assert!(!closed(&mut clients[last]));
        assert!(closed(&mut clients[last - 1]));
        assert!(closed(&mut clients[1]));
        assert!(slots.admit(guest));
    }
}
