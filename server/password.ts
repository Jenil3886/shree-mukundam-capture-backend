import { Algorithm, hash, verify } from '@node-rs/argon2';

const maxPasswordBytes = 256;
const minPasswordLength = 12;

export function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

export function isValidEmail(email: string) {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function isAcceptablePassword(password: string) {
  return (
    password.length > 0 &&
    Buffer.byteLength(password, 'utf8') <= maxPasswordBytes
  );
}

export function passwordPolicy(password: string) {
  return (
    [...password].length >= minPasswordLength && isAcceptablePassword(password)
  );
}

export function hashPassword(password: string) {
  return hash(password, {
    algorithm: Algorithm.Argon2id,
    memoryCost: 19456,
    timeCost: 2,
    parallelism: 1,
  });
}

export function checkPassword(hash: string, password: string) {
  return verify(hash, password);
}
