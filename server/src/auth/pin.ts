import { randomInt } from 'node:crypto';
import bcrypt from 'bcryptjs';

const SALT_ROUNDS = 10;

/** 개인 PIN(숫자 4~6자리) 형식 검증. */
export function isValidPinFormat(pin: string): boolean {
  return /^\d{4,6}$/.test(pin);
}

/** 초기화용 임의 PIN 6자리 (예측할 수 없도록 Math.random 대신 crypto 사용). */
export function generatePin(): string {
  return String(randomInt(1_000_000)).padStart(6, '0');
}

export async function hashPin(pin: string): Promise<string> {
  return bcrypt.hash(pin, SALT_ROUNDS);
}

export async function verifyPin(pin: string, pinHash: string): Promise<boolean> {
  return bcrypt.compare(pin, pinHash);
}
