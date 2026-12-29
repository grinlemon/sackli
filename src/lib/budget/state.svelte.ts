import type { SupabaseClient } from '@supabase/supabase-js';
import type { BalanceMode, BudgetMember, Transaction } from '$lib/types';
import { appliedCommonWeights, defaultWeights, isCommonExpense, storedWeights, withBalanceRule } from './calc';

const DEBOUNCE_MS = 400;

/**
 * État local de la grille : mise à jour optimiste immédiate, écriture différée.
 * Les champs libres sont debouncés pour ne pas écrire à chaque frappe.
 *
 * Sans client Supabase (`null`), c'est la démo : la mise à jour locale a lieu
 * comme d'habitude, mais aucune écriture n'est jamais programmée. Le budget
 * vit le temps de l'onglet, et nulle part ailleurs.
 *
 * Quand le budget suit une règle de répartition, les parts des dépenses
 * communes se recalculent ici après chaque modification. Elles ne s'écrivent
 * pas : la base retient la règle, et le chargement refait le même calcul.
 */
export class BudgetState {
  transactions = $state<Transaction[]>([]);
  error = $state<string | null>(null);
  /** La règle que suivent les dépenses communes ; null = répartition libre. */
  balanceMode = $state<BalanceMode | null>(null);

  #supabase: SupabaseClient | null;
  #budgetId: string;
  #members: BudgetMember[];
  /** Le passage en libre, tant qu'il s'écrit : les autres écritures l'attendent. */
  #releasing: Promise<void> | null = null;
  /** Les écritures parties mais pas encore finies : `flush()` les attend aussi. */
  #inFlight = new Set<Promise<unknown>>();
  #pending = new Map<string, { timer: ReturnType<typeof setTimeout>; run: () => PromiseLike<unknown> }>();

  constructor(
    supabase: SupabaseClient | null,
    budgetId: string,
    transactions: Transaction[],
    members: BudgetMember[],
    balanceMode: BalanceMode | null = null
  ) {
    this.#supabase = supabase;
    this.#budgetId = budgetId;
    // Copie défensive : la grille ne doit pas muter le tableau venu du load.
    this.transactions = transactions.map((t) => ({ ...t }));
    this.#members = members;
    this.balanceMode = balanceMode;
  }

  /** Vrai si les parts de cette ligne viennent de la règle, pas de la ligne elle-même. */
  followsRule(tx: Transaction): boolean {
    return this.balanceMode !== null && isCommonExpense(tx);
  }

  /** Remet les parts du commun d'accord avec les montants. À appeler après toute modification. */
  #applyRule() {
    if (!this.balanceMode) return;
    const ruled = withBalanceRule(this.transactions, this.#members, this.balanceMode);
    this.transactions.forEach((tx, i) => {
      if (isCommonExpense(tx)) tx.splits = ruled[i].splits;
    });
  }

  /**
   * Quitte la règle pour une répartition libre. Les parts du moment sont
   * écrites sur les lignes : rien ne bouge à l'écran, mais elles ne suivront
   * plus les montants et chaque ligne se règle de nouveau à la main.
   */
  async release() {
    const previous = this.balanceMode;
    if (!previous) return;
    const weights = storedWeights(appliedCommonWeights(this.transactions, this.#members), this.#members);
    this.balanceMode = null;
    if (!this.#supabase) return;

    // Les écritures déjà en attente passent d'abord : une ligne qui vient de
    // devenir commune doit l'être en base pour recevoir ses parts.
    const before = this.flush();
    this.#releasing = before.then(async () => {
      const { error } = await this.#db.rpc('set_common_split', {
        target: this.#budgetId,
        mode: null,
        weights: weights && Object.fromEntries(weights)
      });
      if (!error) return;
      this.balanceMode = previous;
      this.#applyRule();
      this.error = `Enregistrement impossible : ${error.message}`;
    });
    await this.#releasing;
  }

  /** Le client, pour les écritures — que `#schedule` ne lance jamais en démo. */
  get #db(): SupabaseClient {
    return this.#supabase!;
  }

  #schedule(key: string, run: () => PromiseLike<unknown>, delay = DEBOUNCE_MS) {
    if (!this.#supabase) return;
    clearTimeout(this.#pending.get(key)?.timer);
    const timer = setTimeout(() => void this.#fire(key), delay);
    this.#pending.set(key, { timer, run });
  }

  #track<T>(write: Promise<T>): Promise<T> {
    const done = write.finally(() => this.#inFlight.delete(done));
    this.#inFlight.add(done);
    return done;
  }

  #fire(key: string): Promise<void> {
    return this.#track(this.#write(key));
  }

  async #write(key: string) {
    const entry = this.#pending.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.#pending.delete(key);
    await this.#releasing;

    const { error } = (await entry.run()) as { error?: { message: string } | null };
    this.error = error ? `Enregistrement impossible : ${error.message}` : null;
  }

  /**
   * Exécute immédiatement les écritures en attente — pas d'annulation silencieuse —
   * et attend celles qui sont déjà parties : au retour, la base est à jour.
   */
  async flush() {
    const releasing = this.#releasing;
    for (const key of [...this.#pending.keys()]) void this.#fire(key);
    await Promise.all(this.#inFlight);
    await releasing;
  }

  get saving() {
    return this.#pending.size > 0;
  }

  patch(id: string, fields: Partial<Transaction>, delay = DEBOUNCE_MS) {
    const tx = this.transactions.find((t) => t.id === id);
    if (!tx) return;
    // Entre revenu et dépense, une ligne commune entre sous la règle ou en sort :
    // les parts d'avant ne valent plus pour ce qu'elle devient.
    const crossing = fields.kind && fields.kind !== tx.kind && tx.member_id === null;
    Object.assign(tx, fields);
    if (this.balanceMode && crossing) this.clearWeights(id);
    this.#applyRule();

    const { splits, ...persisted } = fields as Partial<Transaction> & { splits?: unknown };
    void splits;
    this.#schedule(
      `tx:${id}`,
      () => this.#db.from('transactions').update(persisted).eq('id', id),
      delay
    );
  }

  /**
   * Changer le membre rattaché remet la répartition à son défaut : on supprime
   * les splits explicites plutôt que d'écrire des poids que l'utilisateur n'a pas choisis.
   */
  setMember(id: string, memberId: string | null) {
    const tx = this.transactions.find((t) => t.id === id);
    if (!tx) return;
    tx.member_id = memberId;
    tx.splits = [];
    this.#applyRule();
    // Une répartition encore en attente visait l'ancien rattachement : la
    // rejouer après la suppression ci-dessous réécrirait des poids périmés.
    clearTimeout(this.#pending.get(`splits:${id}`)?.timer);
    this.#pending.delete(`splits:${id}`);

    this.#schedule(
      `member:${id}`,
      async () => {
        await this.#db.from('transaction_splits').delete().eq('transaction_id', id);
        return this.#db.from('transactions').update({ member_id: memberId }).eq('id', id);
      },
      0
    );
  }

  /** Écrit une répartition explicite (le curseur a bougé). */
  setWeights(id: string, weights: Map<string, number>) {
    const tx = this.transactions.find((t) => t.id === id);
    if (!tx) return;

    const rows = [...weights].map(([member_id, weight]) => ({
      transaction_id: id,
      member_id,
      weight
    }));
    tx.splits = rows;
    // Les parts d'un revenu ou d'une dépense personnelle entrent dans la règle.
    this.#applyRule();

    this.#schedule(`splits:${id}`, async () => {
      await this.#db.from('transaction_splits').delete().eq('transaction_id', id);
      return this.#db.from('transaction_splits').insert(rows);
    });
  }

  /**
   * Revient au défaut implicite (100 % pour le membre rattaché, parts égales si
   * commun) en supprimant les splits, plutôt que d'écrire ce qui va de soi.
   * Même clé d'écriture que `setWeights` : une écriture en attente sur cette
   * ligne est remplacée, pas rejouée après.
   */
  clearWeights(id: string) {
    const tx = this.transactions.find((t) => t.id === id);
    if (!tx) return;
    tx.splits = [];
    this.#applyRule();
    this.#schedule(`splits:${id}`, () =>
      this.#db.from('transaction_splits').delete().eq('transaction_id', id)
    );
  }

  /** Curseur à deux membres : pct = part du membre #1. */
  setSliderPercent(id: string, pct: number) {
    if (this.#members.length !== 2) return;
    this.setWeights(
      id,
      new Map([
        [this.#members[0].id, Math.round(pct)],
        [this.#members[1].id, 100 - Math.round(pct)]
      ])
    );
  }

  resetWeights(id: string) {
    const tx = this.transactions.find((t) => t.id === id);
    if (!tx) return;
    this.setWeights(id, defaultWeights(tx.member_id, this.#members));
  }

  async add() {
    // Pendant qu'on quitte la règle, une ligne insérée trop tôt recevrait en base
    // des parts que l'écran ne montre pas.
    await this.#releasing;
    const position = this.transactions.reduce((max, t) => Math.max(max, t.position), -1) + 1;
    const draft = {
      budget_id: this.#budgetId,
      name: 'Nouvelle prévision',
      kind: 'expense' as const,
      amount: 0,
      category_id: null,
      frequency: 'monthly' as const,
      member_id: null,
      account: null,
      position
    };

    if (!this.#supabase) {
      const tx: Transaction = { ...draft, id: crypto.randomUUID(), splits: [] };
      this.transactions.push(tx);
      this.#applyRule();
      return tx.id;
    }

    const insert = async () =>
      this.#db
        .from('transactions')
        .insert(draft)
        .select(
          'id, budget_id, name, kind, amount, category_id, frequency, member_id, account, position'
        )
        .single();
    const { data, error } = await this.#track(insert());

    if (error || !data) {
      this.error = `Ajout impossible : ${error?.message ?? 'inconnu'}`;
      return null;
    }

    const tx = { ...data, amount: Number(data.amount), splits: [] } as Transaction;
    this.transactions.push(tx);
    this.#applyRule();
    return tx.id;
  }

  async remove(id: string) {
    const index = this.transactions.findIndex((t) => t.id === id);
    if (index === -1) return;
    const [removed] = this.transactions.splice(index, 1);
    this.#applyRule();
    if (!this.#supabase) return;

    const drop = async () => this.#db.from('transactions').delete().eq('id', id);
    const { error } = await this.#track(drop());
    if (error) {
      this.transactions.splice(index, 0, removed); // rollback
      this.#applyRule();
      this.error = `Suppression impossible : ${error.message}`;
    }
  }
}
