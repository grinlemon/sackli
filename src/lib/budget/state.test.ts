import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';
import type { BudgetMember, Transaction } from '$lib/types';
import { appliedCommonWeights, memberBreakdown } from './calc';
import { BudgetState } from './state.svelte';

const member = (id: string, position: number): BudgetMember => ({
  id, budget_id: 'b', user_id: null, invite_email: null, display_name: id, position
});
const members = [member('g', 1), member('i', 2)];
const tx = (patch: Partial<Transaction>): Transaction => ({
  id: 't', budget_id: 'b', name: '', kind: 'expense', amount: 0, category_id: null,
  frequency: 'monthly', member_id: null, account: null, position: 0, splits: [], ...patch
});
const lines = () => [
  tx({ id: 'rg', kind: 'income', amount: 6000, member_id: 'g' }),
  tx({ id: 'ri', kind: 'income', amount: 4000, member_id: 'i' }),
  tx({ id: 'loyer', amount: 2000 }),
  tx({ id: 'perso', amount: 500, member_id: 'g' })
];

/** Un client qui note ses écritures au lieu de les envoyer. */
function recorder(rpcError: { message: string } | null = null) {
  const log: string[] = [];
  const calls: unknown[] = [];
  const query = (label: string) => ({
    eq: async () => {
      await new Promise((r) => setTimeout(r, 5));
      log.push(label);
      return { error: null };
    }
  });
  const client = {
    from: (table: string) => ({
      update: () => query(`update ${table}`),
      delete: () => query(`delete ${table}`),
      insert: (row: object) => {
        log.push(`insert ${table}`);
        return Object.assign(Promise.resolve({ error: null }), {
          select: () => ({ single: async () => ({ data: { ...row, id: 'nouvelle' }, error: null }) })
        });
      }
    }),
    rpc: async (name: string, args: unknown) => {
      await new Promise((r) => setTimeout(r, 5));
      log.push(name);
      calls.push(args);
      return { error: rpcError };
    }
  };
  return { log, calls, client: client as unknown as SupabaseClient };
}

const gap = (sheet: BudgetState) => {
  const [a, b] = members.map((m) => memberBreakdown(sheet.transactions, m, members).remaining);
  return Math.abs(a - b);
};
const weights = (sheet: BudgetState, id: string) =>
  sheet.transactions.find((t) => t.id === id)!.splits.map((s) => s.weight);

describe('BudgetState sous une règle', () => {
  it('garde les restes égaux après chaque sorte de modification', async () => {
    const sheet = new BudgetState(null, 'b', lines(), members, 'total');
    sheet.patch('ri', { amount: 5000 });
    expect(gap(sheet)).toBeLessThan(1);
    sheet.patch('loyer', { amount: 36000, frequency: 'yearly' });
    expect(gap(sheet)).toBeLessThan(1);
    const id = (await sheet.add())!;
    sheet.patch(id, { amount: 800 });
    expect(gap(sheet)).toBeLessThan(1);
    sheet.setMember('perso', null);
    expect(gap(sheet)).toBeLessThan(1);
    await sheet.remove(id);
    expect(gap(sheet)).toBeLessThan(1);
  });

  it("suit aussi les parts d'un revenu et d'une dépense personnelle", () => {
    const revenus = new BudgetState(null, 'b', lines(), members, 'income');
    revenus.setWeights('rg', new Map([['g', 50], ['i', 50]]));
    expect(appliedCommonWeights(revenus.transactions, members).get('g')).toBeCloseTo(30, 1);
    revenus.clearWeights('rg');
    expect(appliedCommonWeights(revenus.transactions, members).get('g')).toBeCloseTo(60, 1);

    const restes = new BudgetState(null, 'b', lines(), members, 'total');
    restes.setWeights('perso', new Map([['g', 60], ['i', 40]]));
    expect(gap(restes)).toBeLessThan(1);
  });

  it("n'écrit que la modification, jamais les parts recalculées", async () => {
    const { client, log } = recorder();
    const sheet = new BudgetState(client, 'b', lines(), members, 'income');
    sheet.patch('ri', { amount: 5000 });
    await sheet.flush();
    expect(log).toEqual(['update transactions']);
  });

  it('une ligne qui devient un revenu quitte la règle et ses parts', () => {
    const sheet = new BudgetState(null, 'b', [...lines(), tx({ id: 'x', amount: 100 })], members, 'income');
    sheet.patch('ri', { amount: 5000 });
    expect(weights(sheet, 'x')).toEqual([5455, 4545]);
    sheet.patch('x', { kind: 'income' });
    expect(weights(sheet, 'x')).toEqual([]);
  });

  it('sans règle, une modification ne touche à aucune répartition', () => {
    const sheet = new BudgetState(null, 'b', lines(), members);
    sheet.patch('ri', { amount: 9000 });
    expect(weights(sheet, 'loyer')).toEqual([]);
  });
});

describe('BudgetState — flush', () => {
  it('attend une écriture déjà partie, pas seulement celles en attente', async () => {
    const { client, log } = recorder();
    const sheet = new BudgetState(client, 'b', lines(), members);
    sheet.patch('ri', { amount: 5000 }, 0);
    await new Promise((r) => setTimeout(r, 2));
    expect(log).toEqual([]);
    await sheet.flush();
    expect(log).toEqual(['update transactions']);
  });
});

describe('BudgetState — quitter la règle', () => {
  it("une ligne ajoutée entre-temps s'insère après, avec les parts que l'écran montre", async () => {
    const { client, log } = recorder();
    const sheet = new BudgetState(client, 'b', lines(), members, 'income');
    sheet.patch('ri', { amount: 5000 });
    const done = sheet.release();
    const id = await sheet.add();
    await done;
    expect(log).toEqual(['update transactions', 'set_common_split', 'insert transactions']);
    expect(weights(sheet, id!)).toEqual([]);
  });

  it('écrit les parts du moment, après les modifications en attente et avant les suivantes', async () => {
    const { client, log, calls } = recorder();
    const sheet = new BudgetState(client, 'b', lines(), members, 'income');
    sheet.patch('ri', { amount: 6000 });
    sheet.patch('ri', { amount: 2000 });
    const done = sheet.release();
    sheet.setWeights('loyer', new Map([['g', 50], ['i', 50]]));
    await Promise.all([done, sheet.flush()]);

    expect(calls).toEqual([{ target: 'b', mode: null, weights: { g: 7500, i: 2500 } }]);
    expect(log).toEqual([
      'update transactions',
      'set_common_split',
      'delete transaction_splits',
      'insert transaction_splits'
    ]);
    sheet.patch('ri', { amount: 9000 });
    expect(weights(sheet, 'loyer')).toEqual([50, 50]);
  });

  it("si l'écriture échoue, la règle reste en vigueur et l'erreur se voit", async () => {
    const { client } = recorder({ message: 'réseau' });
    const sheet = new BudgetState(client, 'b', lines(), members, 'income');
    await sheet.release();
    expect(sheet.balanceMode).toBe('income');
    expect(sheet.error).toContain('réseau');
  });
});
