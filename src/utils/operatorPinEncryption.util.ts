import { openValue, seal, secretKey } from './privateValue.util';
const key = () => secretKey('OPERATOR_PIN_ENCRYPTION_KEY');

export function encryptOperatorPin(pin: string, accountId: string): string {
  return seal(Buffer.from(pin), accountId, key()).toString('base64');
}

export function decryptOperatorPin(encrypted: string, accountId: string): string {
  return openValue(Buffer.from(encrypted, 'base64'), accountId, key()).toString('utf8');
}
