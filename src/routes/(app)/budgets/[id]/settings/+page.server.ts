import { fail } from '@sveltejs/kit';
import { storedWeights } from '$lib/budget/calc';
import { BALANCE_LABELS } from '$lib/budget/ui';
import type { BalanceMode, BudgetMember } from '$lib/types';
import type { Actions } from './$types';

/** Les contraintes de la base sont la source de vérité ; on traduit juste. */
function friendly(error: { code?: string; message: string }) {
  if (error.code === '23505') return 'Une catégorie porte déjà ce nom à ce niveau.';
  if (error.code === '23514') return 'Couleur invalide.';
  return error.message;
}

export const actions: Actions = {
  rename: async ({ request, locals, params }) => {
    const form = await request.formData();
    const name = String(form.get('name') ?? '').trim();
    if (!name) return fail(400, { error: 'Le nom ne peut pas être vide.' });

    const { error } = await locals.supabase.from('budgets').update({ name }).eq('id', params.id);
    if (error) return fail(400, { error: error.message });
    return { ok: 'Budget renommé.' };
  },

  /**
   * Règle la répartition de **toutes** les dépenses communes : une règle, que
   * le budget suivra d'elle-même, ou des parts libres écrites sur chaque ligne.
   * Tout passe par `set_common_split()`, pour que la règle et les parts
   * changent ensemble ou pas du tout.
   */
  balanceCommon: async ({ request, locals, params }) => {
    const form = await request.formData();
    const mode = String(form.get('mode') ?? '');

    if (Object.hasOwn(BALANCE_LABELS, mode)) {
      const { error } = await locals.supabase.rpc('set_common_split', { target: params.id, mode });
      if (error) return fail(400, { error: error.message });
      return {
        ok: `Règle « ${BALANCE_LABELS[mode as BalanceMode]} » appliquée. La répartition suivra désormais vos modifications.`
      };
    }
    if (mode !== 'free') return fail(400, { error: 'Règle de répartition inconnue.' });

    const { data } = await locals.supabase
      .from('budget_members')
      .select('id, budget_id, user_id, invite_email, display_name, position')
      .eq('budget_id', params.id)
      .order('position');
    const members = (data ?? []) as BudgetMember[];
    if (!members.length) return fail(400, { error: 'Ce budget n\'a aucun membre.' });

    const parts = new Map(
      members.map((m) => [m.id, Math.max(Number(form.get(`part_${m.id}`)) || 0, 0)])
    );
    if (![...parts.values()].some((part) => part > 0)) {
      return fail(400, { error: 'Au moins une part doit être non nulle.' });
    }

    const weights = storedWeights(parts, members);
    const { error } = await locals.supabase.rpc('set_common_split', {
      target: params.id,
      mode: null,
      weights: weights && Object.fromEntries(weights)
    });
    if (error) return fail(400, { error: error.message });
    return { ok: 'Répartition libre appliquée à toutes les lignes communes.' };
  },

  addMember: async ({ request, locals, params }) => {
    const form = await request.formData();
    const displayName = String(form.get('display_name') ?? '').trim();
    const email = String(form.get('invite_email') ?? '').trim();
    if (!displayName) return fail(400, { error: 'Donnez un nom au membre.' });

    const { data: existing } = await locals.supabase
      .from('budget_members')
      .select('position')
      .eq('budget_id', params.id)
      .order('position', { ascending: false })
      .limit(1);

    const { error } = await locals.supabase.from('budget_members').insert({
      budget_id: params.id,
      display_name: displayName,
      invite_email: email || null,
      position: (existing?.[0]?.position ?? 0) + 1
    });
    if (error) return fail(400, { error: error.message });
    return { ok: `${displayName} a été ajouté.` };
  },

  updateMember: async ({ request, locals }) => {
    const form = await request.formData();
    const id = String(form.get('id') ?? '');
    const displayName = String(form.get('display_name') ?? '').trim();
    const email = String(form.get('invite_email') ?? '').trim();
    if (!displayName) return fail(400, { error: 'Le nom ne peut pas être vide.' });

    const { error } = await locals.supabase
      .from('budget_members')
      .update({ display_name: displayName, invite_email: email || null })
      .eq('id', id);
    if (error) return fail(400, { error: error.message });
    return { ok: 'Membre mis à jour.' };
  },

  removeMember: async ({ request, locals }) => {
    const form = await request.formData();
    const id = String(form.get('id') ?? '');
    const { error } = await locals.supabase.from('budget_members').delete().eq('id', id);
    if (error) return fail(400, { error: error.message });
    return { ok: 'Membre retiré.' };
  },

  addCategory: async ({ request, locals, params }) => {
    const form = await request.formData();
    const name = String(form.get('name') ?? '').trim();
    const parentId = String(form.get('parent_id') ?? '') || null;
    const color = String(form.get('color') ?? '').trim();
    if (!name) return fail(400, { error: 'Donnez un nom à la catégorie.' });

    // Position à la suite des sœurs, pas à la suite de tout le budget : les
    // sous-catégories ont leur propre ordre sous leur parent.
    let query = locals.supabase
      .from('budget_categories')
      .select('position')
      .eq('budget_id', params.id)
      .order('position', { ascending: false })
      .limit(1);
    query = parentId ? query.eq('parent_id', parentId) : query.is('parent_id', null);
    const { data: siblings } = await query;

    const { error } = await locals.supabase.from('budget_categories').insert({
      budget_id: params.id,
      parent_id: parentId,
      name,
      // La contrainte budget_categories_color_on_root_only impose l'un ou l'autre.
      color: parentId ? null : color || '#6b716e',
      position: (siblings?.[0]?.position ?? -1) + 1
    });
    if (error) return fail(400, { error: friendly(error) });
    return { ok: `« ${name} » a été ajoutée.` };
  },

  updateCategory: async ({ request, locals }) => {
    const form = await request.formData();
    const id = String(form.get('id') ?? '');
    const name = String(form.get('name') ?? '').trim();
    const color = String(form.get('color') ?? '').trim();
    if (!name) return fail(400, { error: 'Le nom ne peut pas être vide.' });

    // Le champ couleur n'existe que sur les racines : son absence dit le niveau.
    const fields = color ? { name, color } : { name };
    const { error } = await locals.supabase.from('budget_categories').update(fields).eq('id', id);
    if (error) return fail(400, { error: friendly(error) });
    return { ok: 'Catégorie mise à jour.' };
  },

  removeCategory: async ({ request, locals }) => {
    const form = await request.formData();
    const id = String(form.get('id') ?? '');
    const { error } = await locals.supabase.from('budget_categories').delete().eq('id', id);
    if (error) return fail(400, { error: friendly(error) });
    return { ok: 'Catégorie supprimée. Les lignes concernées sont désormais sans catégorie.' };
  }
};
