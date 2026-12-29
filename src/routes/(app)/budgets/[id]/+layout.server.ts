import { error } from '@sveltejs/kit';
import { loadBudget } from '$lib/budget/load';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async ({ locals, params, depends }) => {
  // Ce chargement est partagé par tous les écrans du budget et ne se rejoue pas
  // en passant de l'un à l'autre : la grille le périme quand elle est quittée.
  depends('budget:lines');
  const loaded = await loadBudget(locals.supabase, params.id);
  // RLS filtre déjà : une ligne absente signifie "pas membre" ou "n'existe pas".
  if (!loaded) error(404, 'Budget introuvable');
  return loaded;
};
