import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const globalsCss = readFileSync(
	resolve(import.meta.dirname, '../../src/styles/globals.css'),
	'utf8',
);

describe('OLED dark mode stylesheet contract', () => {
	it('binds Tailwind dark: utilities to the .dark class', () => {
		expect(globalsCss).toContain('@custom-variant dark (&:where(.dark, .dark *));');
	});

	it('keeps primary dark surfaces true #000000 black', () => {
		expect(globalsCss).toMatch(/\.dark\s*\{[^}]*--color-background:\s*#000000;/);
		expect(globalsCss).toMatch(/\.dark\s*\{[^}]*--color-card:\s*#000000;/);
		expect(globalsCss).toMatch(/\.dark\s*\{[^}]*--color-popover:\s*#000000;/);
		expect(globalsCss).toMatch(/\.dark\s*\{[^}]*--color-sidebar:\s*#000000;/);
		expect(globalsCss).toMatch(/\.dark body\s*\{[^}]*background:\s*#000000;/);
		expect(globalsCss).toMatch(/\.dark \.app-shell::before\s*\{[^}]*background:\s*#000000;/);
		expect(globalsCss).toMatch(/\.dark \.surface-card\s*\{[^}]*background:\s*#000000;/);
		expect(globalsCss).toMatch(/\.dark \.surface-muted\s*\{[^}]*background:\s*#000000;/);
	});
});
