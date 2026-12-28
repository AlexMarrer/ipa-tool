/**
 * Repositories of one journal (`journal.repositories` in `config.json`, D-29). Every repository keeps its
 * own workspace; only the journal reads several of them. Nothing is written outside the main workspace.
 */
import path from 'node:path';
import { locateRepository, notInitializedError, openWorkspace, type WorkspaceContext } from '../core/context.js';
import { EXIT, IpaError } from '../core/errors.js';
import { samePath } from '../core/paths.js';

export interface JournalRepository {
  ctx: WorkspaceContext;
  /** Prefix of snapshot references, for example `api` in `api/S000004:E001`; `null` for a single repository. */
  label: string | null;
}

async function openAdditional(main: WorkspaceContext, configured: string): Promise<WorkspaceContext> {
  try {
    const location = await locateRepository({ repo: path.resolve(main.repoRoot, configured), dataDir: main.dataRoot });
    if (location.entry === null) throw notInitializedError(location);
    const ctx = await openWorkspace(location, location.entry, main.clock);
    // One journal has one day: the time zone of the main repository decides its limits.
    return { ...ctx, config: { ...ctx.config, timezone: main.config.timezone } };
  } catch (error) {
    if (!(error instanceof IpaError)) throw error;
    throw new IpaError(error.code, error.exitCode, `journal.repositories in config.json, Eintrag "${configured}": ${error.message}`, { cause: error });
  }
}

/** Repository ID without its random suffix, unless two repositories would then share a label. */
export function repositoryLabels(repositoryIds: readonly string[]): string[] {
  const short = repositoryIds.map((id) => id.replace(/-[0-9a-f]{6}$/, ''));
  return short.map((label, index) => (short.filter((other) => other === label).length > 1 ? repositoryIds[index]! : label));
}

/** The main repository first, then `journal.repositories` in the order of the configuration. */
export async function resolveJournalRepositories(main: WorkspaceContext): Promise<JournalRepository[]> {
  const contexts = [main];
  for (const configured of main.config.journal?.repositories ?? []) {
    const ctx = await openAdditional(main, configured);
    if (contexts.some((other) => samePath(other.repoRoot, ctx.repoRoot))) {
      throw new IpaError(
        'config_invalid',
        EXIT.usage,
        `journal.repositories in config.json, Eintrag "${configured}": ${ctx.repoRoot} gehört bereits zum Journal. ` +
          'Das Hauptrepository ist immer dabei und wird nicht eingetragen.',
      );
    }
    contexts.push(ctx);
  }
  if (contexts.length === 1) return [{ ctx: main, label: null }];
  const labels = repositoryLabels(contexts.map((ctx) => ctx.repositoryId));
  return contexts.map((ctx, index) => ({ ctx, label: labels[index]! }));
}
