import type { PackageMetrics } from '../../src/data/types';

export const CVSR_PACKAGES = ['CP1', 'CP2-3', 'CP4'] as const;
export type CvsrPackage = (typeof CVSR_PACKAGES)[number];
export type CountPair = { delivered: number; total: number; remaining?: number };
export type DatedCountPair = CountPair & { asOf: string };
export type ParcelAcquisitionAudit = {
  totalNeeded: number;
  priorAcquired: number;
  modifications: number;
  acquired: number;
  remaining: number;
  asOf: string;
};
type ProgressCount = { complete: number; total: number };

export type CvsrRowKind = 'structure' | 'guideway';
export type CvsrRowTable = 'underway' | 'completed';
export type CvsrRowProgress = {
  cp: CvsrPackage;
  kind: CvsrRowKind;
  table: CvsrRowTable;
  location: string;
  footnote: 'substantially_complete' | 'partially_open' | null;
  /** Absent in reports that publish no schedule columns; transcribed rows may carry none. */
  start?: string;
  finish?: string;
  completion: number | null;
  monthlyProgress: number | null;
  quote: string;
  /**
   * Chart-format rows only: the report counts the row complete, but neither it nor the
   * completion register dates that. `finish` is then still the last published forecast.
   */
  completionUndated?: true;
};

/** Published span appended to guideway labels, e.g. `Fowler Ave to Davis Ave (1.35 Miles)`. */
const PUBLISHED_SPAN = /\s*\(\d+(?:\.\d+)?\s*Miles\)$/i;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

function rowMonth(value: string): string {
  const [name, year] = value.split('-');
  const month = MONTHS.indexOf(name as (typeof MONTHS)[number]) + 1;
  if (month === 0) throw new Error(`invalid CVSR row month: ${value}`);
  return `20${year}-${String(month).padStart(2, '0')}`;
}

/**
 * Parses the Authority's row-level construction-progress tables. Package and
 * table headings are stateful because continued pages do not always repeat the
 * package heading in extracted text.
 */
export function parseRowProgress(
  text: string,
  reportFile?: string,
  isKnownLabel?: (kind: CvsrRowKind, label: string) => boolean,
): CvsrRowProgress[] {
  const normalized = normalizeCvsrText(text);
  const lines = normalized.split(/\r?\n/).map((line) => line.trim());
  const rows: CvsrRowProgress[] = [];
  const summaries = new Map<string, { completed: number; underway: number }>();
  let cp: CvsrPackage | undefined;
  let kind: CvsrRowKind | undefined;
  let table: CvsrRowTable | undefined;
  const rowPattern =
    /^(?<location>\S.*?)\s+(?<start>[A-Z][a-z]{2}-\d{2})\s+(?<finish>[A-Z][a-z]{2}-\d{2})\s+(?<pct>\d+(?:\.\d+)?%|Open)(?:\s+(?<monthly>\d+(?:\.\d+)?%|[\u2013-]))?$/;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const packageHeading = /^CP\s*(1|2[-–]3|4)\s*[–—-]\s*Construction Progress\b/i.exec(line);
    if (packageHeading) {
      cp = packageHeading[1] === '1' ? 'CP1' : packageHeading[1] === '4' ? 'CP4' : 'CP2-3';
      table = undefined;
      kind = undefined;
      continue;
    }

    const tableHeading = /^(Structures|Guideways)\s*-\s*(Underway|Completed)(?:\s+\(cont['’]d\))?/i.exec(
      line.replace(/\s+(?:#\s*)+$/, ''),
    );
    if (tableHeading) {
      if (!cp) throw new Error(`CVSR row table has no construction package: ${line}`);
      kind = tableHeading[1].toLowerCase().startsWith('structure') ? 'structure' : 'guideway';
      table = tableHeading[2].toLowerCase() as CvsrRowTable;
      continue;
    }

    if (/^(?:Report Notes|Footnotes|--\s*\d+\s+of\s+\d+\s*--)$/i.test(line)) {
      table = undefined;
      kind = undefined;
      continue;
    }

    if (cp && /\b(?:Structures|Guideways)\s+Complete\b.*\bUnderway\b.*\bNot Started\b/i.test(line)) {
      const summaryKind: CvsrRowKind = /Structures/i.test(line) ? 'structure' : 'guideway';
      for (let lookahead = index + 1; lookahead <= Math.min(index + 3, lines.length - 1); lookahead += 1) {
        const counts = lines[lookahead].match(/\d+/g)?.map(Number);
        if (counts?.length === 3) {
          summaries.set(`${cp}:${summaryKind}`, { completed: counts[0], underway: counts[1] });
          break;
        }
      }
    }

    if (!cp || !kind || !table) continue;
    const match = rowPattern.exec(line);
    if (!match?.groups) continue;
    const raw = match.groups.location;
    // The published span is appended to guideway labels. ArcGIS `Limits` and the
    // structure crosswalk both key on the bare label; `quote` keeps the verbatim line.
    let location = raw.replace(PUBLISHED_SPAN, '');
    let footnote: CvsrRowProgress['footnote'] = null;
    if (isKnownLabel && !isKnownLabel(kind, location)) {
      // `pdftotext` inlines the footnote marker `1`, glued (`Cross Creek1`) or spaced
      // (`Ave 24 1`), and outside the span (`Fowler Ave to Davis Ave (1.35 Miles)1`).
      // Only a label that resolves without it was anchored: genuine numeric names
      // (`Avenue 11`) do not resolve once their last digit is stripped.
      const anchored = (/^(?<head>.*?)\s*1$/.exec(raw)?.groups?.head ?? '').replace(PUBLISHED_SPAN, '');
      if (anchored && isKnownLabel(kind, anchored)) {
        location = anchored;
        footnote = cp === 'CP1' ? 'partially_open' : 'substantially_complete';
      }
    }
    const percent = match.groups.pct;
    const monthly = match.groups.monthly;
    rows.push({
      cp,
      quote: line.replace(/\s+(?:\u2013|-)$/, ''),
      kind,
      table,
      location,
      footnote,
      start: rowMonth(match.groups.start),
      finish: rowMonth(match.groups.finish),
      completion: percent === 'Open' ? null : Number.parseFloat(percent) / 100,
      monthlyProgress: !monthly || monthly === '-' || monthly === '\u2013'
        ? null
        : Number.parseFloat(monthly) / 100,
    });
  }

  if (/(?:Structures|Guideways)\s*-\s*(?:Underway|Completed)/i.test(normalized) && rows.length === 0) {
    throw new Error(`${reportFile ?? 'CVSR report'} contains row progress tables but yielded zero rows`);
  }
  for (const [key, summary] of summaries) {
    const [summaryCp, summaryKind] = key.split(':') as [CvsrPackage, CvsrRowKind];
    const completed = rows.filter((row) => row.cp === summaryCp && row.kind === summaryKind && row.table === 'completed').length;
    const underway = rows.filter((row) => row.cp === summaryCp && row.kind === summaryKind && row.table === 'underway').length;
    if (completed !== summary.completed || underway !== summary.underway) {
      throw new Error(
        `${summaryCp} ${summaryKind} row counts ${completed} completed/${underway} underway do not match summary ${summary.completed}/${summary.underway}`,
      );
    }
  }
  return rows;
}

/** What a chart-format report no longer prints for a row, carried from the last reviewed transcription. */
export type CvsrRowSchedule = {
  table: CvsrRowTable;
  start?: string;
  finish?: string;
  footnote: CvsrRowProgress['footnote'];
};

export function chartRowKey(cp: CvsrPackage, kind: CvsrRowKind, location: string): string {
  return `${cp}|${kind}|${location}`;
}

const CHART_PAGE = /^CP\s*(1|2[-–]3|4)\s*[–—-]\s*Construction Progress:\s*(Structures|Guideway Miles)\b/i;
const CHART_ROW = /^(?<location>\S.*?)(?:\s*\(\d+(?:\.\d+)?\s*Miles?\))?\s+--\s+(?<pct>\d+(?:\.\d+)?)%$/;

/**
 * Parses the per-location charts the Authority has published since the October 2026
 * report in place of its Underway/Completed tables. The chart text gives each row's
 * label, span and percentage. The completed/underway split is the report's own printed
 * rule: complete at 100%, or above the `greater than N%` threshold a package prints
 * unless the report names the row an exception. A row the register already holds
 * complete stays complete. Schedule months, which the charts do not print, come from
 * `schedule`; a row first counted complete after it takes its completion month from
 * `completionMonths`, and is flagged `completionUndated` while that has no entry.
 * Returns null when the text carries no chart rows. Throws when the charts and the
 * register disagree about which rows exist, or an exception names no row; the caller
 * checks the split against the package counts the report prints.
 */
export function parseChartRowProgress(
  text: string,
  dataMonth: string,
  reportFile: string,
  schedule: ReadonlyMap<string, CvsrRowSchedule>,
  completionMonths: Readonly<Record<string, string>>,
): { rows: CvsrRowProgress[]; viaductMiles: Partial<Record<CvsrPackage, number>> } | null {
  type Group = {
    cp: CvsrPackage;
    kind: CvsrRowKind;
    threshold: number | null;
    exceptions: string[];
    rows: Array<{ location: string; completion: number; quote: string }>;
  };
  const groups = new Map<string, Group>();
  const viaductMiles: Partial<Record<CvsrPackage, number>> = {};
  let group: Group | undefined;
  // An exception list that wraps runs on until the line that ends its sentence.
  let exceptionList: string | undefined;
  for (const line of normalizeCvsrText(text).split(/\r?\n/).map((entry) => entry.trim())) {
    const heading = CHART_PAGE.exec(line);
    if (heading) {
      const cp: CvsrPackage = heading[1] === '1' ? 'CP1' : heading[1] === '4' ? 'CP4' : 'CP2-3';
      const kind: CvsrRowKind = heading[2].toLowerCase() === 'structures' ? 'structure' : 'guideway';
      const key = `${cp}|${kind}`;
      group = groups.get(key);
      if (!group) {
        group = { cp, kind, threshold: null, exceptions: [], rows: [] };
        groups.set(key, group);
      }
      exceptionList = undefined;
      continue;
    }
    if (/^--\s*\d+\s+of\s+\d+\s*--$/.test(line)) {
      group = undefined;
      exceptionList = undefined;
      continue;
    }
    if (!group) continue;
    if (exceptionList === undefined) {
      const opening = /are the exception:\s*(.*)$/i.exec(line);
      if (opening) exceptionList = opening[1];
    } else {
      exceptionList = `${exceptionList} ${line}`;
    }
    if (exceptionList !== undefined) {
      if (exceptionList.endsWith('.')) {
        group.exceptions.push(
          ...exceptionList.slice(0, -1).split(/\s*,\s*(?:and\s+)?|\s+and\s+/).map((label) => label.trim()).filter(Boolean),
        );
        exceptionList = undefined;
      }
      continue;
    }
    const row = CHART_ROW.exec(line);
    if (row?.groups) {
      group.rows.push({ location: row.groups.location, completion: Number(row.groups.pct) / 100, quote: line });
      continue;
    }
    const threshold = /Substantially completed \(greater than (\d+(?:\.\d+)?)%\)/i.exec(line);
    if (threshold) group.threshold = Number(threshold[1]) / 100;
    // The report has spelled it both `approx.` and `appox.`.
    const viaduct = /includes\s+app?r?ox\.?\s*(\d+(?:\.\d+)?)\s+miles of Type 1 structures/i.exec(line);
    if (viaduct) viaductMiles[group.cp] = Number(viaduct[1]);
  }
  const charted = [...groups.values()].filter((entry) => entry.rows.length > 0);
  if (charted.length === 0) return null;

  const rows: CvsrRowProgress[] = [];
  const seen = new Set<string>();
  for (const { cp, kind, threshold, exceptions, rows: chartRows } of charted) {
    const strangers = exceptions.filter((label) => !chartRows.some((row) => row.location === label));
    if (strangers.length > 0) {
      throw new Error(`${reportFile}: ${cp} ${kind} completion exceptions name no chart row: ${strangers.join(', ')}`);
    }
    for (const { location, completion, quote } of chartRows) {
      const key = chartRowKey(cp, kind, location);
      const carried = schedule.get(key);
      if (!carried) throw new Error(`${reportFile}: chart row "${location}" (${cp} ${kind}) is not in the schedule register`);
      if (seen.has(key)) throw new Error(`${reportFile}: chart row "${location}" (${cp} ${kind}) appears twice`);
      seen.add(key);
      const month = completionMonths[key];
      const registered = carried.table === 'completed' || (month !== undefined && month <= dataMonth);
      const completed = registered
        || completion >= 1
        || (threshold !== null && completion > threshold && !exceptions.includes(location));
      const sinceRegister = completed && carried.table !== 'completed';
      const finish = sinceRegister && registered ? month : carried.finish;
      rows.push({
        cp,
        kind,
        table: completed ? 'completed' : 'underway',
        location,
        footnote: sinceRegister ? (completion < 1 ? 'substantially_complete' : null) : carried.footnote,
        ...(carried.start ? { start: carried.start } : {}),
        ...(finish ? { finish } : {}),
        completion,
        monthlyProgress: null,
        quote,
        ...(completed && !registered ? { completionUndated: true as const } : {}),
      });
    }
  }
  const absent = [...schedule.keys()].filter((key) => !seen.has(key));
  if (absent.length > 0) {
    throw new Error(`${reportFile}: schedule register rows missing from the charts: ${absent.join(', ')}`);
  }
  return { rows, viaductMiles };
}

const PACKAGE_LABELS: Record<CvsrPackage, string> = {
  CP1: '1',
  'CP2-3': '2[-–]?3',
  CP4: '4',
};

const EXPLICIT_PACKAGE_ORDER =
  String.raw`CP[-\s]*1(?:\s+Number)?(?![-\d])\s+CP[-\s]*2[-–\s]+3(?:\s+Number)?(?![-\d])\s+CP[-\s]*4(?:\s+Number)?(?![-\d])`;

export function normalizeCvsrText(text: string): string {
  return text.replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ');
}

export function normalizeDataMonth(value: string): string {
  if (/^20\d{2}-(?:0[1-9]|1[0-2])(?:-\d{2})?$/.test(value)) return value.slice(0, 7);
  const named = /^(January|February|March|April|May|June|July|August|September|October|November|December)(?:\s+\d{1,2},?)?\s+(20\d{2})$/i.exec(value.trim());
  if (!named) throw new Error(`invalid data month: ${value}`);
  const months = [
    'january', 'february', 'march', 'april', 'may', 'june',
    'july', 'august', 'september', 'october', 'november', 'december',
  ];
  return `${named[2]}-${String(months.indexOf(named[1].toLowerCase()) + 1).padStart(2, '0')}`;
}

export function parseDataMonth(
  text: string,
  reportFile: string,
  legacyDates: Readonly<Record<string, string>>,
): string {
  const dateMatch = /data\s+through\s*:?[ \n]+([A-Z][a-z]+(?:\s+\d{1,2},?)?\s+20\d{2})/i.exec(text)
    ?? /Central Valley Status Report\s+([A-Z][a-z]+\s+20\d{2})\s+data/i.exec(text);
  const value = dateMatch?.[1] ?? legacyDates[reportFile];
  if (!value) throw new Error('missing data-month date');
  return normalizeDataMonth(value);
}

/**
 * Publication month of a report — the month it was posted under on hsr.ca.gov,
 * which is not the data month. Strict: returns null rather than guessing.
 */
export function parseReportMonth(text: string): string | null {
  const match = /([A-Z][a-z]+)\s+(20\d{2})\s+Report\s*\(\s*data\s+through/i.exec(text)
    ?? /Central Valley Status Report\s*[-\u2013\u2014]?\s*([A-Z][a-z]+)\s+(20\d{2})/i.exec(text);
  if (!match) return null;
  try {
    return normalizeDataMonth(`${match[1]} ${match[2]}`);
  } catch {
    return null;
  }
}

function integer(value: string): number {
  return Number(value.replaceAll(',', ''));
}

export function validateCountPair(pair: CountPair, context: string): CountPair {
  const values = [pair.delivered, pair.total, ...(pair.remaining === undefined ? [] : [pair.remaining])];
  if (values.some((value) => !Number.isFinite(value) || !Number.isInteger(value) || value < 0)) {
    throw new Error(`${context}: counts must be finite nonnegative integers`);
  }
  if (pair.delivered > pair.total) throw new Error(`${context}: delivered exceeds total`);
  if (pair.remaining !== undefined && pair.total - pair.delivered !== pair.remaining) {
    throw new Error(`${context}: total - delivered does not equal remaining`);
  }
  return pair;
}

function sectionBetween(text: string, start: RegExp, end: RegExp): string {
  const startMatch = start.exec(text);
  if (!startMatch) return '';
  const remainder = text.slice(startMatch.index + startMatch[0].length);
  const endMatch = end.exec(remainder);
  return endMatch ? remainder.slice(0, endMatch.index) : remainder;
}

/** Round half-up at `places`; the Authority rounds 62.5% to 63%, not to 62%. */
function roundHalfUp(value: number, places: number): number {
  const factor = 10 ** places;
  return Math.sign(value) * Math.round(Math.abs(value) * factor + Number.EPSILON) / factor;
}

/**
 * Every exec-summary progress bullet that prints a percentage must be reproduced by
 * its own complete/underway/not-started breakdown. That is what proves the derived
 * denominator against the report instead of against a hardcoded package total: all
 * 75 bullets that print one across the 107 local reports reproduce exactly.
 */
function checkedCounts(count: ProgressCount, printedPct: string | undefined, context: string): ProgressCount {
  if (printedPct === undefined) return count;
  if (!(count.total > 0)) throw new Error(`${context}: printed ${printedPct}% against a zero total`);
  const places = printedPct.includes('.') ? 1 : 0;
  const derived = roundHalfUp((count.complete / count.total) * 100, places);
  if (derived !== Number(printedPct)) {
    throw new Error(`${context}: ${count.complete} of ${count.total} is ${derived}%, but the report prints ${printedPct}%`);
  }
  return count;
}

function packageCounts(
  section: string,
  cp: string,
  fallbackTotal: number,
  context: string,
): ProgressCount | null {
  const prefix = `Construction Package\\s*${cp}\\s*[–—-]`;
  const completeOfTotal = new RegExp(`${prefix}[^\\n]*?([0-9.]+)\\s+of\\s+([0-9.]+)[^\\n]*?complete`, 'i').exec(section);
  if (completeOfTotal) return { complete: Number(completeOfTotal[1]), total: Number(completeOfTotal[2]) };

  const breakdown = new RegExp(`${prefix}[^\\n]*?(?<complete>[0-9.]+)\\s+(?:construction\\s+)?complete(?:d)?(?:\\s*\\((?<pct>[0-9.]+)%\\))?[^\\n]*?(?<underway>[0-9.]+)\\s+underway[^\\n]*?(?<notstarted>[0-9.]+)\\s+not started`, 'i').exec(section);
  if (breakdown?.groups) {
    const complete = Number(breakdown.groups.complete);
    const total = complete + Number(breakdown.groups.underway) + Number(breakdown.groups.notstarted);
    // Rounded at construction: 21.1 + 0.1 is 21.200000000000003 in IEEE-754, and the
    // denominator the report states is 21.2.
    return checkedCounts({ complete, total: Math.round(total * 10) / 10 }, breakdown.groups.pct, context);
  }

  const parenthetical = new RegExp(`${prefix}[^\\n]*?\\(\\s*([0-9.]+)\\s+underway\\s*,\\s*([0-9.]+)\\s+completed?\\s*\\)`, 'i').exec(section);
  if (parenthetical) return { complete: Number(parenthetical[2]), total: fallbackTotal };
  // "All guideway miles started" says not-started is zero, so the breakdown gives the
  // denominator here exactly as it does above; the package constant is not a source.
  const allActive = new RegExp(`${prefix}[^\\n]*?(?<complete>[0-9.]+)\\s+(?:construction\\s+)?complete(?:d)?(?:\\s*\\((?<pct>[0-9.]+)%\\))?[^\\n]*?(?<underway>[0-9.]+)\\s+underway[^\\n]*?all\\s+(?:structures|guideway(?:\\s+miles)?)\\s+(?:in\\s+active\\s+construction|started)`, 'i').exec(section);
  if (allActive?.groups) {
    const complete = Number(allActive.groups.complete);
    const total = complete + Number(allActive.groups.underway);
    return checkedCounts({ complete, total: Math.round(total * 10) / 10 }, allActive.groups.pct, context);
  }
  return null;
}

function tableCompletedCounts(
  progressText: string,
  kind: 'Structures' | 'Guideway',
  totals: Record<CvsrPackage, number>,
): Record<CvsrPackage, ProgressCount> | null {
  const row = new RegExp(`^${kind}\\s+([0-9.]+)\\s+([0-9.]+)\\s+([0-9.]+)\\s+([0-9.]+)\\s+([0-9.]+)\\s+([0-9.]+)\\s+[0-9.]+\\s+[0-9.]+\\s+[0-9.]+\\s*$`, 'im').exec(progressText);
  if (!row) return null;
  return {
    CP1: { complete: Number(row[2]), total: totals.CP1 },
    'CP2-3': { complete: Number(row[4]), total: totals['CP2-3'] },
    CP4: { complete: Number(row[6]), total: totals.CP4 },
  };
}

export function parseProgressMetrics(
  text: string,
  dataMonth: string,
): Record<CvsrPackage, PackageMetrics> {
  const progressStart = /CP Construction(?: Progress|\/Underway)(?:\s*\([^)]*\))?/i.exec(text);
  if (!progressStart) throw new Error('missing completed-progress section');
  const progressText = text.slice(progressStart.index);
  const structuresSection = sectionBetween(progressText, /Structures\s*[–—-]/i, /Guideway\s*[–—-]/i);
  const guidewaySection = sectionBetween(progressText, /Guideway\s*[–—-]/i, /(?:Utility Relocations Status|Report Notes|--\s*\d+\s+of)/i);
  const structureTotals: Record<CvsrPackage, number> = {
    CP1: 33,
    'CP2-3': dataMonth < '2025-01' ? 49 : 48,
    CP4: 11,
  };
  const guidewayTotals: Record<CvsrPackage, number> = { CP1: 32, 'CP2-3': 65, CP4: 22 };
  const tableStructures = tableCompletedCounts(progressText, 'Structures', structureTotals);
  const tableGuideway = tableCompletedCounts(progressText, 'Guideway', guidewayTotals);
  const result = {} as Record<CvsrPackage, PackageMetrics>;
  for (const cp of CVSR_PACKAGES) {
    const label = PACKAGE_LABELS[cp];
    const structures = packageCounts(structuresSection, label, structureTotals[cp], `${dataMonth} ${cp} structures`) ?? tableStructures?.[cp];
    const guideway = packageCounts(guidewaySection, label, guidewayTotals[cp], `${dataMonth} ${cp} guideway`) ?? tableGuideway?.[cp];
    if (!structures) throw new Error(`missing ${cp} structure completed-progress metrics`);
    if (!guideway) throw new Error(`missing ${cp} guideway completed-progress metrics`);
    result[cp] = {
      structuresComplete: structures.complete,
      structuresTotal: structures.total,
      guidewayMilesComplete: guideway.complete,
      guidewayMilesTotal: guideway.total,
      sourceId: 'cvsr',
    };
  }
  return result;
}

function semanticOrder(
  header: string,
  labels: ReadonlyArray<readonly [keyof CountPair, RegExp]>,
): Array<keyof CountPair> | null {
  const positions = labels.map(([key, pattern]) => ({ key, index: pattern.exec(header)?.index ?? -1 }));
  if (positions.some(({ index }) => index < 0)) return null;
  positions.sort((a, b) => a.index - b.index);
  return positions.map(({ key }) => key);
}

function parseSemanticRow(
  text: string,
  cp: CvsrPackage,
  heading: RegExp,
  labels: ReadonlyArray<readonly [keyof CountPair, RegExp]>,
  context: string,
): CountPair | null {
  const headingMatch = heading.exec(text);
  if (!headingMatch) return null;
  const section = text.slice(headingMatch.index, headingMatch.index + 9000);
  const row = new RegExp(
    `CP\\s*${PACKAGE_LABELS[cp]}(?![-\\d])\\s+([0-9,]+)\\s+([0-9,]+)\\s+([0-9,]+)`,
    'i',
  ).exec(section);
  if (row) {
    const header = section.slice(0, row.index);
    const order = semanticOrder(header, labels);
    if (!order || order.length !== 3) return null;
    const pair: Partial<CountPair> = {};
    order.forEach((key, index) => { pair[key] = integer(row[index + 1]); });
    if (pair.delivered === undefined || pair.total === undefined) return null;
    return validateCountPair(pair as CountPair, `${context} ${cp}`);
  }

  const packageOrder = new RegExp(EXPLICIT_PACKAGE_ORDER, 'i');
  if (!packageOrder.test(section)) {
    throw new Error(`${context} ${cp}: semantic table is missing explicit CP 1, CP 2-3, CP 4 order`);
  }
  const pair: Partial<CountPair> = {};
  for (const [key, pattern] of labels) {
    const matches = [...section.matchAll(new RegExp(pattern.source, 'gi'))];
    const columns = matches.flatMap((match) => {
      const start = match.index + match[0].length;
      const nextLabel = labels
        .flatMap(([, candidate]) => {
          const next = new RegExp(candidate.source, 'gi');
          next.lastIndex = start;
          const found = next.exec(section);
          return found ? [found.index] : [];
        })
        .sort((a, b) => a - b)[0] ?? Math.min(start + 500, section.length);
      const values = [
        ...section
          .slice(start, nextLabel)
          .matchAll(/\b[0-9][0-9,]*\b(?!\s*%)/g),
      ].map((value) => integer(value[0]));
      return values.length === 3 ? [values] : [];
    });
    if (columns.length !== 1) {
      throw new Error(`${context} ${cp}: semantic column ${key} must contain exactly three package values`);
    }
    pair[key] = columns[0][CVSR_PACKAGES.indexOf(cp)];
  }
  if (pair.delivered === undefined || pair.total === undefined) return null;
  return validateCountPair(pair as CountPair, `${context} ${cp}`);
}

const UTILITY_STATUSES = [
  ['notStarted', /NOT STARTED/i],
  ['approved', /APPROVED TO START/i],
  ['inProgress', /IN PROGRESS/i],
  ['delivered', /RELOCATED/i],
  ['total', /TOTAL/i],
] as const;

function utilityStatusRows(
  section: string,
  cp: CvsrPackage,
  packageColumns: boolean,
): Record<(typeof UTILITY_STATUSES)[number][0], number> {
  const result = {} as Record<(typeof UTILITY_STATUSES)[number][0], number>;
  for (const [key, label] of UTILITY_STATUSES) {
    const statusLabel = key === 'total'
      ? String.raw`(?:^|\n)\s*TOTAL(?:\s+[A-Za-z]+){0,3}`
      : label.source;
    const row = packageColumns
      ? new RegExp(
          `${statusLabel}\\s+([0-9,]+)\\s+([0-9,]+)\\s+([0-9,]+)\\s+([0-9,]+)(?:\\s+[0-9.]+%)?(?!\\s+[0-9,]+)`,
          'gi',
        )
      : new RegExp(`${statusLabel}\\s+([0-9,]+)\\s+[0-9.]+%`, 'gi');
    const matches = [...section.matchAll(row)];
    if (key === 'approved' && matches.length === 0) {
      result[key] = 0;
      continue;
    }
    if (matches.length === 0) {
      throw new Error(`utilities ${cp}: Summary by Utility Type is missing ${label.source}`);
    }
    const valueIndex = packageColumns ? CVSR_PACKAGES.indexOf(cp) + 1 : 1;
    result[key] = matches.reduce((sum, match) => sum + integer(match[valueIndex]), 0);
  }
  return result;
}

export function parseUtilityTypeStatusPair(text: string, cp: CvsrPackage): CountPair | null {
  if (!/Summary by Utility Type/i.test(text)) return null;

  const combinedHeading = /(?:CP\s*1-4\s*[–—-]\s*Summary by|CP\s*1-4\s*[–—-]\s*Utility Relocation Summary[\s\S]{0,200}?Summary by) Utility Type/i.exec(text);
  let section: string;
  let packageColumns: boolean;
  if (combinedHeading) {
    const remainder = text.slice(combinedHeading.index, combinedHeading.index + 15000);
    const end = /CP\s*1-4\s*[–—-]\s*(?:Real Property|Right-of-Way)/i.exec(
      remainder.slice(combinedHeading[0].length),
    );
    section = end
      ? remainder.slice(0, combinedHeading[0].length + end.index)
      : remainder;
    if (!new RegExp(EXPLICIT_PACKAGE_ORDER, 'i').test(section)) {
      throw new Error(`utilities ${cp}: Summary by Utility Type is missing explicit CP 1, CP 2-3, CP 4 columns`);
    }
    packageColumns = true;
  } else {
    const packageHeading = new RegExp(
      `CP\\s*${PACKAGE_LABELS[cp]}(?![-\\d])\\s*[–—-]\\s*Summary by Utility Type`,
      'i',
    ).exec(text);
    if (!packageHeading) {
      throw new Error(`utilities ${cp}: Summary by Utility Type is missing a package table`);
    }
    const remainder = text.slice(packageHeading.index, packageHeading.index + 12000);
    const nextSection = /\nCP\s*(?:1|2[-–]?3|4)\s*[–—-]\s*(?!Summary by Utility Type)/i.exec(
      remainder.slice(packageHeading[0].length),
    );
    section = nextSection
      ? remainder.slice(0, packageHeading[0].length + nextSection.index)
      : remainder;
    packageColumns = false;
  }

  const statuses = utilityStatusRows(section, cp, packageColumns);
  return validateCountPair(
    {
      delivered: statuses.delivered,
      total: statuses.total,
      remaining: statuses.notStarted + statuses.approved + statuses.inProgress,
    },
    `utilities ${cp} type/status detail`,
  );
}

function constructionPackageSections(text: string, cp: CvsrPackage): string[] {
  const ownHeading = new RegExp(`Construction Package\\s*${PACKAGE_LABELS[cp]}(?![-\\d])`, 'ig');
  const ownMatches = [...text.matchAll(ownHeading)];
  return ownMatches.map((heading) => {
    const start = heading.index + heading[0].length;
    const remainder = text.slice(start);
    const nextPackage = /Construction Package\s*(1|2[-–]?3|4)(?![-\d])/ig;
    let next: RegExpExecArray | null;
    while ((next = nextPackage.exec(remainder)) !== null) {
      const normalized = next[1].replace('–', '-');
      if (normalized !== PACKAGE_LABELS[cp].replace('[-–]?', '-')) {
        return remainder.slice(0, next.index);
      }
    }
    return remainder;
  });
}

export function parseUtilityPair(text: string, cp: CvsrPackage): CountPair | null {
  const direct = new RegExp(
    `Construction Package\\s*${PACKAGE_LABELS[cp]}(?![-\\d])[^\\n]{0,250}?Relocated:\\s*([0-9,]+)[^\\n]{0,250}?Total:\\s*([0-9,]+)`,
    'i',
  ).exec(text);
  const packageMatches = constructionPackageSections(text, cp).flatMap(
    (section) => [...section.matchAll(/Relocated:\s*([0-9,]+)[\s\S]{0,500}?Total:\s*([0-9,]+)/gi)],
  );
  const labelled = direct ?? packageMatches.at(-1);
  const packageSummary = labelled
    ? validateCountPair(
        { delivered: integer(labelled[1]), total: integer(labelled[2]) },
        `utilities ${cp}`,
      )
    : parseSemanticRow(
        text,
        cp,
        /CP\s*1-4\s*[–—-]\s*Utility Relocations(?: Status| Summary)?/i,
        [
          ['total', /Total Relocations/i],
          ['delivered', /Relocated to Date/i],
          ['remaining', /Remaining(?: Utility)?(?: Relocations)?/i],
        ],
        'utilities',
      );

  const detail = parseUtilityTypeStatusPair(text, cp);
  if (!detail) return packageSummary;
  if (!packageSummary) {

    throw new Error(`utilities ${cp}: package-level summary is missing for type/status reconciliation`);
  }
  if (detail.delivered !== packageSummary.delivered || detail.total !== packageSummary.total) {
    throw new Error(
      `utilities ${cp}: type/status detail ${detail.delivered}/${detail.total} does not match package summary ${packageSummary.delivered}/${packageSummary.total}`,
    );
  }
  return packageSummary;
}

function packageProgressSection(text: string, cp: CvsrPackage): string {
  const start = new RegExp(`CP\\s*${PACKAGE_LABELS[cp]}\\s*Progress`, 'ig');
  const matches = [...text.matchAll(start)];
  if (matches.length === 0) return '';
  const first = matches[0].index;
  const nextPackage = /CP\s*(?:1|2[-–]?3|4)\s*Progress/ig;
  nextPackage.lastIndex = first + matches[0][0].length;
  let next: RegExpExecArray | null;
  while ((next = nextPackage.exec(text)) !== null) {
    if (!new RegExp(`CP\\s*${PACKAGE_LABELS[cp]}\\s*Progress`, 'i').test(next[0])) {
      return text.slice(first, next.index);
    }
  }
  return text.slice(first);
}

/**
 * A construction-package section runs from its own heading to the next `CP … –`
 * heading. Without that bound a candidate section reads its row out of the
 * following acquisition, railroad, or package section instead of its own.
 */
function boundedCpSection(text: string, heading: RegExpExecArray, maxLength: number): string {
  const boundary = /(?:^|\r?\n)[ \t]*CP\s*(?:1-4|1|2[-–]?3|4)\s*[–—-]/g;
  boundary.lastIndex = heading.index + heading[0].length;
  const next = boundary.exec(text);
  return text.slice(
    heading.index,
    Math.min(next?.index ?? text.length, heading.index + maxLength),
  );
}

function parseDeliveryTable(text: string, cp: CvsrPackage): CountPair | null {
  const heading = /CP\s*1-4\s*[–—-]\s*Real Property\/Right-of-Way\s*\(ROW\)(?!\s*Railroad)[\s\S]{0,100}?(?:To Be Delivered vs\. Delivered|Parcels Delivered to DB)/i.exec(text);
  if (!heading) return null;
  const section = boundedCpSection(text, heading, 8000);
  const row = new RegExp(
    `CP\\s*${PACKAGE_LABELS[cp]}(?![-\\d])\\s+([0-9,]+)\\s+([0-9,]+)\\s+([0-9,]+)`,
    'i',
  ).exec(section);
  if (!row) return null;
  return validateCountPair(
    { remaining: integer(row[1]), delivered: integer(row[2]), total: integer(row[3]) },
    `parcels ${cp}`,
  );
}

function parseParcelTable(text: string, cp: CvsrPackage): CountPair | null {
  const headings = text.matchAll(
    /CP\s*(1-4|1|2[-–]?3|4)\s*[–—-]\s*(?:Right-of-Way\s*\(ROW\)\s*Summary|ROW Summary)/gi,
  );
  let invalid: Error | undefined;
  for (const heading of headings) {
    const headingPackage = heading[1].replace('–', '-');
    if (headingPackage !== '1-4' && headingPackage !== PACKAGE_LABELS[cp].replace('[-–]?', '-')) {
      continue;
    }
    const remainder = boundedCpSection(text, heading, 12000);
    const railroad = /\bROW\b[^\n]{0,100}\bRailroad\b|\bRailroad\b[^\n]{0,100}\bSummary\b/i.exec(remainder);
    const section = railroad ? remainder.slice(0, railroad.index) : remainder;
    try {
      const pair = parseSemanticRow(
        section,
        cp,
        /(?:Right-of-Way\s*\(ROW\)\s*Summary|ROW Summary)/i,
        [
          ['total', /(?:Estimated\s+)?Total\s+(?:Needed\s+Parcels|Parcels\s+Needed|Needed)\b/i],
          ['delivered', /(?:Total\s+Parcels\s+)?Delivered(?:\s+to\s+Date)?\b/i],
          ['remaining', /Remaining(?:\s+Parcels(?:\s+to\s+be\s+Delivered)?)?\b/i],
        ],
        'parcels',
      );
      if (pair) return pair;
    } catch (error) {
      invalid = error instanceof Error ? error : new Error(String(error));
    }
  }
  if (invalid) throw invalid;
  return null;
}


/**
 * Cumulative parcels delivered to the design-builder, by construction package.
 *
 * Precedence is by how directly a source section names that measure. The
 * package ROW Summary table is the authority; the delivery table is the same
 * measure in the later layout; the narrative forms are the pre-table wording.
 * Acquisition counts are a different measure and are never substituted — a
 * report that publishes no cumulative delivery yields `null`, which the
 * pipeline records as a typed field gap.
 */
export function parseParcelPair(text: string, cp: CvsrPackage): CountPair | null {
  const august2019 = sectionBetween(
    text,
    /ROW Parcels Acquired by Month/i,
    /Central Valley Status Report/i,
  );
  const augustValues = cpTableRow(august2019, cp);
  if (augustValues && augustValues.length >= 7 && /Additional\s+parcels\s+in\s+August/i.test(august2019)) {
    const [publishedTotal, , excludingRailroads, , , additional, currentRemaining] = augustValues.slice(-7);
    const base = cp === 'CP4' ? publishedTotal : excludingRailroads;
    const total = base + additional;
    return validateCountPair(
      { delivered: total - currentRemaining, total, remaining: currentRemaining },
      `2019-08 parcels ${cp}`,
    );
  }
  // An unusable ROW Summary is only fatal when nothing else names the metric,
  // so hold the rejection until the remaining strategies have been tried.
  let invalidTable: Error | undefined;
  try {
    const table = parseParcelTable(text, cp);
    if (table) return table;
  } catch (error) {
    invalidTable = error instanceof Error ? error : new Error(String(error));
  }
  const delivery = parseDeliveryTable(text, cp);
  if (delivery) return delivery;

  const section = packageProgressSection(text, cp);
  const legacyMatches = [
    ...section.matchAll(
      /(?:Total Parcels|Estimated Total Parcels Needed)\s*:\s*([0-9,]+)[\s\S]{0,150}?(?:Parcels Delivered|Total Parcels Delivered to Date)\s*:\s*([0-9,]+)/gi,
    ),
  ];
  const legacy = legacyMatches.at(-1);
  if (legacy) {
    return validateCountPair(
      { delivered: integer(legacy[2]), total: integer(legacy[1]) },
      `parcels ${cp}`,
    );
  }
  const deliveredFirst = new RegExp(
    `Construction Package\\s*${PACKAGE_LABELS[cp]}(?![-\\d])[\\s\\S]{0,300}?Total Parcels Delivered to Date\\s*[–—:-]\\s*([0-9,]+)[\\s\\S]{0,150}?Estimated Total Parcels Needed\\s*[–—:-]\\s*([0-9,]+)`,
    'i',
  ).exec(text);
  if (deliveredFirst) {
    return validateCountPair(
      { delivered: integer(deliveredFirst[1]), total: integer(deliveredFirst[2]) },
      `parcels ${cp}`,
    );
  }
  if (invalidTable) throw invalidTable;
  return null;
}

/**
 * The sentence stating the CP 1-4 delivery total, however the report words it: a line
 * with `All required … parcels … delivered` carrying exactly one `N of M`. `quote` runs
 * from `All required` to the later of the pair and the word `delivered`.
 */
function programParcelSentence(text: string): { pair: CountPair; quote: string } | null {
  for (const line of text.split(/\r?\n/)) {
    const start = line.search(/All required\b/i);
    if (start === -1) continue;
    const sentence = line.slice(start);
    const delivered = /\bdelivered\b/i.exec(sentence);
    if (!delivered || !/\bparcels\b/i.test(sentence)) continue;
    const pairs = [...sentence.matchAll(/([0-9][0-9,]*)\s+of\s+([0-9][0-9,]*)/g)];
    if (pairs.length !== 1) return null;
    const [pair] = pairs;
    const end = Math.max(pair.index + pair[0].length, delivered.index + delivered[0].length);
    return {
      pair: validateCountPair({ delivered: integer(pair[1]), total: integer(pair[2]) }, 'program parcels'),
      quote: sentence.slice(0, end),
    };
  }
  return null;
}

/**
 * Cumulative parcels delivered to the design-builder as the report states it for
 * CP 1-4. Recorded only when the report prints the pair itself; package tables are
 * never summed into it.
 */
export function parseProgramParcelDelivery(text: string): CountPair | null {
  return programParcelSentence(text)?.pair ?? null;
}

/** First data month whose reports stop printing the per-package parcel split. */
export const PINNED_PARCELS_FROM = '2026-05';

/**
 * Split published by the June 24, 2026 report (data through April 2026): every package at
 * zero parcels remaining, 1,080 + 985 + 223 = 2,288.
 */
export const PINNED_PARCEL_SPLIT: Readonly<Record<CvsrPackage, CountPair>> = {
  CP1: { delivered: 1080, total: 1080 },
  'CP2-3': { delivered: 985, total: 985 },
  CP4: { delivered: 223, total: 223 },
};

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/**
 * Package parcel values for a report that prints only the completed program total.
 *
 * Applies by rule, not by file name, so each new monthly report needs no code edit: from
 * `PINNED_PARCELS_FROM` on, a report publishing no package split must restate the exact
 * program total that the pinned split sums to. Returns null when every package publishes
 * its own split (nothing to pin); throws when the split is partial, the program total is
 * absent or has moved, so a stale pin fails loudly instead of ageing into a fabricated value.
 */
export function derivePinnedParcels(
  text: string,
  dataMonth: string,
  reportFile: string,
  published: Readonly<Record<CvsrPackage, { parcelsTotal?: number }>>,
  detail?: string,
): { values: Record<CvsrPackage, CountPair>; detail: string } | null {
  if (dataMonth < PINNED_PARCELS_FROM) return null;
  const own = CVSR_PACKAGES.filter((cp) => published[cp].parcelsTotal !== undefined);
  if (own.length === CVSR_PACKAGES.length) return null;
  if (own.length > 0) {
    throw new Error(`${reportFile}: ${own.join(', ')} publishes its own parcel split but the other packages do not`);
  }
  const program = programParcelSentence(text);
  if (!program) {
    throw new Error(`${reportFile}: a pinned parcel split needs this report's own program total, which it does not publish`);
  }
  const programPin = program.pair;
  const delivered = CVSR_PACKAGES.reduce((sum, cp) => sum + PINNED_PARCEL_SPLIT[cp].delivered, 0);
  const total = CVSR_PACKAGES.reduce((sum, cp) => sum + PINNED_PARCEL_SPLIT[cp].total, 0);
  if (programPin.delivered !== delivered || programPin.total !== total) {
    throw new Error(
      `${reportFile}: program parcels ${programPin.delivered}/${programPin.total} no longer pin the June 2026 split ${delivered}/${total}`,
    );
  }
  const [year, month] = dataMonth.split('-');
  return {
    values: { ...PINNED_PARCEL_SPLIT },
    detail: detail
      ?? `This report (data through ${MONTH_NAMES[Number(month) - 1]} ${year}) prints no package parcel split and restates the completed program total, "${program.quote}". The separate values are sourced from June 2026 report (data through April 2026) which publishes that same total.`,
  };
}

function cpTableRow(section: string, cp: CvsrPackage): number[] | null {
  const label = cp === 'CP1' ? String.raw`CP\s*1(?![-\d])` : cp === 'CP2-3' ? String.raw`CP\s*2[-–]3` : String.raw`CP\s*4(?![-\d])`;
  const line = section.split(/\r?\n/).find((candidate) => new RegExp(`^\\s*${label}\\s+`, 'i').test(candidate));
  if (!line) return null;
  return [...line.matchAll(/-?[0-9][0-9,]*/g)].map((match) => integer(match[0]));
}

function monthEnd(dataMonth: string): string {
  const [year, month] = dataMonth.split('-').map(Number);
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
}

export function parseParcelAcquisitionAudit(text: string, cp: CvsrPackage): ParcelAcquisitionAudit | null {
  const section = sectionBetween(
    text,
    /CP\s*1-4\s+ROW Parcel Acquisition Summary/i,
    /CP\s*1-4\s+ROW Railroad|CP\s*1-4\s+[–—-]\s+ROW Acquired/i,
  );
  if (!/November 30,\s*2019[\s\S]*March 9,\s*2020/i.test(section)) return null;
  const values = cpTableRow(section, cp);
  if (!values || values.length < 6) return null;
  const [totalNeeded, priorAcquired, , modifications, acquired, remaining] = values.slice(-6);
  if (totalNeeded !== priorAcquired + remaining) {
    throw new Error(`2020-01 parcel acquisition audit ${cp} does not satisfy A = B + F`);
  }
  return {
    totalNeeded,
    priorAcquired,
    modifications,
    acquired,
    remaining,
    asOf: '2020-03-09',
  };
}

export function parseParcelAcquisitionPair(
  text: string,
  cp: CvsrPackage,
  dataMonth: string,
): DatedCountPair | null {
  const legacy = sectionBetween(
    text,
    /ROW Parcels to be Acquired and Remaining/i,
    /(?:Notes:|ROW Railroad|Land Conveyance)/i,
  );
  if (legacy) {
    const values = cpTableRow(legacy, cp);
    if (values && values.length >= 6) {
      const [priorTotal, priorAcquired, , optimized, acquiredThisMonth, remaining] = values.slice(-6);
      const pair = validateCountPair(
        {
          total: priorTotal - optimized,
          delivered: priorAcquired + acquiredThisMonth,
          remaining,
        },
        `parcel acquisition ${dataMonth} ${cp}`,
      );
      return { ...pair, asOf: monthEnd(dataMonth) };
    }
  }

  if (parseParcelAcquisitionAudit(text, cp)) return null;
  const current = sectionBetween(
    text,
    /ROW Parcel Acquisition Summary/i,
    /ROW Acquired but Not Delivered|Parcel Delivery to DB|ROW Railroad/i,
  );
  if (!current) return null;
  const values = cpTableRow(current, cp);
  if (!values || values.length < 6) return null;
  const [, , total, , , acquired] = values.slice(-6);
  return {
    ...validateCountPair({ delivered: acquired, total }, `parcel acquisition ${dataMonth} ${cp}`),
    asOf: /March 9,\s*2020/i.test(current) ? '2020-03-09' : monthEnd(dataMonth),
  };
}

export function parseRailroadParcelPair(text: string, cp: CvsrPackage): CountPair | null {
  const section = sectionBetween(
    text,
    /(?:Real Property\/Right-of-Way \(ROW\) Railroad|ROW Railroad (?:Parcels|Summary))/i,
    /(?:Actual vs\. Forecast|ROW Railroad Delivery|Report Notes)/i,
  );
  if (!section) return null;
  const values = cpTableRow(section, cp);
  if (!values || values.length < 3) return null;
  const [first, second, third] = values.slice(-3);
  const header = section.slice(0, section.search(/\n\s*CP\s*(?:1|2[-–]3|4)\b/i));
  const remainingIndex = header.search(/Railroad Parcels to be (?:Delivered|Acquired)/i);
  const totalIndex = header.search(/Total (?:Needed )?Railroad Parcels/i);
  const remainingFirst = /To Be Delivered vs\. Delivered/i.test(section)
    || (remainingIndex >= 0 && totalIndex >= 0 && remainingIndex < totalIndex);
  const total = remainingFirst ? third : first;
  const delivered = second;
  const remaining = remainingFirst ? first : third;
  try {
    return validateCountPair({ delivered, total, remaining }, `railroad parcels ${cp}`);
  } catch {
    return null;
  }
}
