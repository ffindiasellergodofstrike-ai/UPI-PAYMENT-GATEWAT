import { problem } from './payments.mjs';

export function customerDetails(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      typeof value.name !== 'string' || typeof value.mobile !== 'string' || typeof value.email !== 'string') {
    throw problem(400, 'Provide name, mobile and email together in customer');
  }

  const name = value.name.normalize('NFC').trim().replace(/ +/g, ' ');
  if (!name || name.length > 100 || /\p{Cc}/u.test(name)) throw problem(400, 'Invalid customer name');

  let mobile = value.mobile.trim().replace(/[ ()-]/g, '');
  if (/^[6-9]\d{9}$/.test(mobile)) mobile = '+91' + mobile;
  if (!/^\+[1-9]\d{7,14}$/.test(mobile)) throw problem(400, 'Use an Indian mobile number or an international number with its country code');

  const email = value.email.trim();
  if (email.length > 254 || !/^[^\s@\p{Cc}]{1,64}@[a-z\d](?:[a-z\d.-]*[a-z\d])?\.[a-z\d]{2,}$/iu.test(email) ||
      email.includes('..')) throw problem(400, 'Invalid customer email');
  const at = email.lastIndexOf('@');
  return { name, mobile, email: email.slice(0, at + 1) + email.slice(at + 1).toLowerCase() };
}
