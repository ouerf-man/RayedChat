import { createHmac, timingSafeEqual } from 'node:crypto';
export function sessionCookie(secret) {
  const expires = Date.now() + 7 * 86400000;
  const value = `${expires}.${createHmac('sha256', secret).update(String(expires)).digest('hex')}`;
  return `rc_session=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=604800`;
}
export function hasSession(request, secret) {
  const raw = request.headers.get('cookie')?.split(';').map(s => s.trim()).find(s => s.startsWith('rc_session='))?.slice(11);
  if (!raw) return false;
  const [time, sig] = raw.split('.');
  if (!/^\d+$/.test(time || '') || Number(time) < Date.now() || Number(time) > Date.now() + 8 * 86400000 || !/^[a-f0-9]{64}$/.test(sig || '')) return false;
  return timingSafeEqual(Buffer.from(sig, 'hex'), createHmac('sha256', secret).update(time).digest());
}
