import type { en } from './strings.ts';

export const S: Partial<typeof en> = {
  // advanced/features/prompts/index.ts
  button: "Borrar conversación y reiniciar",
  title: "¿Borrar la conversación actual y reiniciar?",
  body: "Guarda los cambios de esta página, borra el contexto de la conversación actual de Coo y reinicia con el prompt del sistema actualizado. El borrado no se puede deshacer. Memory y la personalidad se conservan.",
  clearing: "Iniciando una nueva conversación…",
  cleared: "Nueva conversación iniciada",
  // release.ts
  repoHint: 'Abrir el proyecto Coopanion en GitHub',
};
