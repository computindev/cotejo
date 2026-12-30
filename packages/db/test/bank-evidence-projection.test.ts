import { describe, expect, it } from 'vitest';
import { movementContentDisagrees } from '../src/bank-evidence-projection.js';

describe('movementContentDisagrees — word-boundary & minimum-specificity description matching (P2-A)', () => {
  it('treats partial-word / partial-number prefixes as distinct movements when RUT and folio are absent', () => {
    expect(
      movementContentDisagrees(
        { description: 'Proveedor A', rawHash: 'hash-a' },
        { description: 'Proveedor AB', rawHash: 'hash-ab' },
      ),
    ).toBe(true);

    expect(
      movementContentDisagrees(
        { description: 'Proveedor AB', rawHash: 'hash-ab' },
        { description: 'Proveedor A', rawHash: 'hash-a' },
      ),
    ).toBe(true);

    expect(
      movementContentDisagrees(
        { description: 'factura 80', rawHash: 'hash-80' },
        { description: 'factura 801', rawHash: 'hash-801' },
      ),
    ).toBe(true);

    expect(
      movementContentDisagrees(
        { description: 'factura 801', rawHash: 'hash-801' },
        { description: 'factura 80', rawHash: 'hash-80' },
      ),
    ).toBe(true);

    // Even when rawHashes are omitted (e.g. legacy rows), partial-word prefixes MUST disagree.
    expect(
      movementContentDisagrees(
        { description: 'Proveedor A' },
        { description: 'Proveedor AB' },
      ),
    ).toBe(true);
    expect(
      movementContentDisagrees(
        { description: 'factura 80' },
        { description: 'factura 801' },
      ),
    ).toBe(true);
  });

  it('rejects bare 1-word generic prefixes and ultra-short prefixes from matching longer descriptions', () => {
    expect(
      movementContentDisagrees(
        { description: 'TEF', rawHash: 'hash-tef' },
        { description: 'TEF Proveedor B', rawHash: 'hash-tef-b' },
      ),
    ).toBe(true);

    expect(
      movementContentDisagrees(
        { description: 'Transferencia', rawHash: 'hash-trf' },
        { description: 'Transferencia Proveedor B', rawHash: 'hash-trf-b' },
      ),
    ).toBe(true);

    expect(
      movementContentDisagrees(
        { description: 'Pago', rawHash: 'hash-pago' },
        { description: 'Pago Proveedor B', rawHash: 'hash-pago-b' },
      ),
    ).toBe(true);

    expect(
      movementContentDisagrees(
        { description: 'A B', rawHash: 'hash-short' },
        { description: 'X A B Y', rawHash: 'hash-long' },
      ),
    ).toBe(true);
  });

  it('allows exact description equality even for short single-word descriptions', () => {
    expect(
      movementContentDisagrees(
        { description: 'TEF', rawHash: 'hash-csv' },
        { description: 'tef', rawHash: 'hash-ofx' },
      ),
    ).toBe(false);
  });

  it('still merges legitimate CSV -> OFX NAME - MEMO descriptions on whole-word boundaries', () => {
    expect(
      movementContentDisagrees(
        { description: 'Transferencia Proveedor A', rawHash: 'hash-csv' },
        { description: 'PROVEEDOR A SPA - Transferencia Proveedor A', rawHash: 'hash-ofx' },
      ),
    ).toBe(false);

    // Symmetric when OFX arrives before CSV
    expect(
      movementContentDisagrees(
        { description: 'PROVEEDOR A SPA - Transferencia Proveedor A', rawHash: 'hash-ofx' },
        { description: 'Transferencia Proveedor A', rawHash: 'hash-csv' },
      ),
    ).toBe(false);

    // Handles accents and punctuation normalization
    expect(
      movementContentDisagrees(
        { description: 'Transferencia Proveedor Á F8005', rawHash: 'hash-csv-accent' },
        { description: 'PROVEEDOR A SPA - Transferencia Proveedor A F8005', rawHash: 'hash-ofx-accent' },
      ),
    ).toBe(false);
  });
});
