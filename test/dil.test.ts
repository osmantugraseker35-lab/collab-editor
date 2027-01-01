import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { en, tr, translate } from '../src/web/i18n.ts';

const holes = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();

test('her metnin iki dili de var', () => {
  expect(Object.keys(tr).sort()).toEqual(Object.keys(en).sort());
  for (const key of Object.keys(en) as (keyof typeof en)[]) {
    expect(en[key].trim(), key).not.toBe('');
    expect(tr[key].trim(), key).not.toBe('');
    expect(holes(tr[key]), key).toEqual(holes(en[key]));
  }
});

test('sayfada ve kabukta kullanılan her anahtar sözlükte', () => {
  const html = readFileSync('index.html', 'utf8');
  const shell = readFileSync('masaustu/src/share.rs', 'utf8');
  for (const [, key] of html.matchAll(/data-text="(\w+)"/g)) expect(en).toHaveProperty(key);
  const codes = [...shell.matchAll(/"(code-invalid|host-closed|unreachable|lost|mismatch|revoked|share-failed|host-full)\b/g)];
  expect(codes.length).toBeGreaterThan(0);
  for (const [, code] of codes) expect(en).toHaveProperty(code.replace(/-(\w)/, (_, letter: string) => letter.toUpperCase()));
});

test('sunucunun her cevabının İngilizcesi var', () => {
  const files = ['server/api', 'server/accounts', 'server/rooms', 'server/server', 'sync/room'];
  const sources = files.map((file) => readFileSync(`src/${file}.ts`, 'utf8')).join('\n');
  const found = [...sources.matchAll(/(?:Refused\(\d+, |reject(?:All)?\(|FormatError\()(['`])(.*?)\1/g)];
  expect(found.length).toBeGreaterThan(20);
  for (const [, , text] of found) {
    const message = text.replace(/\$\{[^}]*\}/g, '5');
    expect(translate(message, 'en'), message).not.toBe(message);
    expect(translate(message, 'tr')).toBe(message);
  }
});
