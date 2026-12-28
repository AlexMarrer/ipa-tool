/**
 * One journal for several repositories (`journal.repositories`, D-29): every repository keeps its own
 * workspace and its own snapshot numbers, the draft joins their day.
 */
import { writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import type { Config } from '../../src/core/config.js';
import { repositoryLabels } from '../../src/journal/repositories.js';
import type { PipelineEnv } from '../helpers/analysis.js';
import { createTempRepo } from '../helpers/git-repo.js';
import { captureAt, contextAt, draftOf, draftsOf, journalAt, journalInputOf, journalRepo, noteAt } from '../helpers/journal.js';
import { unchanged } from '../helpers/snapshots.js';
import { createTempDir, listTree, portable, readJsonFile } from '../helpers/workspace.js';
import { bracketRefs, section } from './markdown.js';

const DAY = '2026-10-14';
const START = `${DAY}T08:00:00+02:00`;
const measured = (minutes: number) => ({ minutes, basis: 'measured' as const, start: null, end: null });

async function changeConfig(env: PipelineEnv, change: (config: Config) => void): Promise<void> {
  const file = `${env.workspace}/config.json`;
  const config = await readJsonFile<Config>(file);
  change(config);
  await writeFile(file, JSON.stringify(config));
}

async function twoRepositories(): Promise<{ main: PipelineEnv; other: PipelineEnv }> {
  const main = await journalRepo(START);
  const other = await journalRepo(START, { dataDir: main.dataDir, files: { 'b.php': 'eins\n' } });
  await changeConfig(main, (config) => {
    config.journal = { repositories: [other.repo.root] };
  });
  return { main, other };
}

async function changeAndCapture(env: PipelineEnv, file: string, at: string, mode?: string): Promise<void> {
  await env.repo.write(file, 'eins\nzwei\n');
  expect((await captureAt(env, at, mode)).exitCode).toBe(0);
}

describe('ipa journal über mehrere Repositories (D-29)', () => {
  it('fasst Belege und Notizen beider Repositories zusammen und hält gleiche Snapshot-Nummern auseinander', async () => {
    const { main, other } = await twoRepositories();
    await changeAndCapture(main, 'a.txt', `${DAY}T10:00:00+02:00`, 'analysis');
    await changeAndCapture(other, 'b.php', `${DAY}T10:30:00+02:00`, 'analysis');
    const late = await noteAt(main, `${DAY}T12:00:00+02:00`, { type: 'activity', text: 'Endpunkt gebaut', time: measured(45) });
    const early = await noteAt(other, `${DAY}T11:00:00+02:00`, { type: 'activity', text: 'Formular gebaut', time: measured(30), refs: ['S000002:E001'] });
    const before = await listTree(other.workspace);

    const run = await unchanged(other.repo, () => journalAt(main, `${DAY}T18:00:00+02:00`));
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.modelCalls).toHaveLength(1);

    const input = await journalInputOf(main, run.runId);
    const ids = [(await contextAt(main, START)).repositoryId, (await contextAt(other, START)).repositoryId];
    expect(input.repositories?.map((entry) => entry.repositoryId)).toEqual(ids);
    const [a, b] = input.repositories!.map((entry) => entry.label) as [string, string];
    expect(a).not.toBe(b);
    expect(input.analyses.map((entry) => entry.snapshotId)).toEqual([`${a}/S000002`, `${b}/S000002`]);
    expect(input.analyses[1]?.derived?.implemented[0]?.evidence[0]).toMatch(new RegExp(`^${b}/S000002:E\\d{3}$`));
    expect(new Set(input.allowedEvidenceIds).size).toBe(input.allowedEvidenceIds.length);
    expect(input.notes.map((note) => note.id)).toEqual([early.id, late.id]);
    expect(input.notes[0]?.refs).toEqual([`${b}/S000002:E001`]);
    expect(input.timeSummary.totals).toEqual({ measuredMinutes: 75, estimatedMinutes: 0 });

    const { markdown, record } = await draftOf(main, DAY, run.runId);
    expect(record.repositories).toEqual(input.repositories);
    expect(markdown).toContain(`- Repositories: ${a}, ${b}\n`);
    const done = section(markdown, 'Ausgeführte Arbeiten');
    expect(done).toMatch(new RegExp(`Änderung an a\\.txt \\[${a}/S000002:E\\d{3}\\]`));
    expect(done).toMatch(new RegExp(`Änderung an b\\.php \\[${b}/S000002:E\\d{3}\\]`));
    expect(record.sources.map((source) => source.ref).sort()).toEqual([...new Set(bracketRefs(markdown))].sort());
    const source = record.sources.find((entry) => entry.path === 'b.php');
    expect(source).toMatchObject({ kind: 'state_delta', snapshotId: `${b}/S000002`, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });

    // Only the main workspace is written.
    expect(await draftsOf(main.workspace)).toHaveLength(2);
    expect(await listTree(other.workspace)).toEqual(before);
  });

  it('nennt offene Analysen mit ihrem Repository, sendet gleiche Kontextdateien einmal und arbeitet auch ohne KI', async () => {
    const { main, other } = await twoRepositories();
    const dir = await createTempDir('kontext');
    const shared = portable(`${dir}/planung.md`);
    const extra = portable(`${dir}/schnittstelle.md`);
    await writeFile(shared, '# Planung\n');
    await writeFile(extra, '# Schnittstelle\n');
    await changeConfig(main, (config) => {
      config.context.files = [shared];
    });
    await changeConfig(other, (config) => {
      config.context.files = [shared, extra];
    });
    await changeAndCapture(other, 'b.php', `${DAY}T10:30:00+02:00`);
    await noteAt(main, `${DAY}T11:00:00+02:00`, { type: 'activity', text: 'Endpunkt gebaut' });

    const withClaude = await journalAt(main, `${DAY}T17:00:00+02:00`);
    expect(withClaude.exitCode, withClaude.stderr).toBe(0);
    const input = await journalInputOf(main, withClaude.runId);
    const b = input.repositories![1]!.label;
    expect(input.context.map((entry) => entry.path)).toEqual([shared, extra]);
    expect(new Set(input.context.map((entry) => entry.id)).size).toBe(2);

    const run = await journalAt(main, `${DAY}T18:00:00+02:00`, { noAi: true });
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout).toContain(`${b}/S000002 (pending)`);
    const { markdown } = await draftOf(main, DAY, run.runId);
    expect(section(markdown, 'Offene Analysen und Erfassungslücken')).toContain(`Analyse ${b}/S000002 (pending)`);
  });

  it('nennt an einem Tag ohne Aufnahme die Repositories; das andere Repository allein bleibt ein einfaches Journal', async () => {
    const { main, other } = await twoRepositories();
    const day = '2026-10-15';
    await noteAt(main, `${day}T11:00:00+02:00`, { type: 'activity', text: 'Recherche' });
    const run = await journalAt(main, `${day}T18:00:00+02:00`, { noAi: true });
    expect(run.exitCode, run.stderr).toBe(0);
    const { markdown, record } = await draftOf(main, day, run.runId);
    const gaps = section(markdown, 'Offene Analysen und Erfassungslücken');
    expect(record.repositories).toHaveLength(2);
    for (const { label } of record.repositories!) expect(gaps).toContain(`Keine Aufnahme: ${label}: Keine Aufnahme an diesem Tag`);

    const alone = await journalAt(other, `${day}T18:00:00+02:00`, { noAi: true });
    const draft = await draftOf(other, day, alone.runId);
    expect(draft.record.repositories).toBeUndefined();
    expect(draft.markdown).not.toContain('- Repositories:');
  });

  it('lehnt nicht initialisierte und doppelte Repositories mit Exit-Code 2 ab und schreibt nichts', async () => {
    const { main, other } = await twoRepositories();
    const foreign = await createTempRepo({ files: { 'c.txt': 'eins\n' } });
    for (const [repositories, message] of [
      [[foreign.root], 'ist nicht initialisiert'],
      [[main.repo.root], 'gehört bereits zum Journal'],
      [[other.repo.root, `${other.repo.root}/.`], 'gehört bereits zum Journal'],
    ] as const) {
      await changeConfig(main, (config) => {
        config.journal = { repositories: [...repositories] };
      });
      await expect(journalAt(main, `${DAY}T18:00:00+02:00`)).rejects.toMatchObject({
        exitCode: 2,
        message: expect.stringMatching(new RegExp(`^journal\\.repositories in config\\.json, Eintrag .*${message}`)),
      });
    }
    expect(await draftsOf(main.workspace)).toEqual([]);
  });
});

describe('repositoryLabels', () => {
  it('kürzt die Zufallsendung nur, wenn die Namen eindeutig bleiben', () => {
    expect(repositoryLabels(['yooos-api-3fa9c1', 'yoocontrol-0a1b2c'])).toEqual(['yooos-api', 'yoocontrol']);
    expect(repositoryLabels(['app-3fa9c1', 'app-0a1b2c', 'web-aaaaaa'])).toEqual(['app-3fa9c1', 'app-0a1b2c', 'web']);
  });
});
