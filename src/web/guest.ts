/**
 * Kodla katılınan belgenin bu bilgisayardaki adı. Davet eden hangi adı söylerse söylesin yerel bir belgeye
 * denk gelmesin diye adın kendisi değil, paylaşanın sertifika parmak iziyle birlikte özeti kullanılır.
 */
export async function guestRoom(host: string, room: string): Promise<string> {
  if (!/^[0-9a-f]{64}$/.test(host) || !/^[a-z0-9]{8,40}$/.test(room)) throw new Error('davet geçersiz');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${host}:${room}`));
  return `k${[...new Uint8Array(digest, 0, 16)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}
