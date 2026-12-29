import { refreshAgents } from './agents.js';
import { alerts } from './alerts.js';
import { fuelReport } from './fuelReport.js';
import { rotationOutlook } from './rotationConfig.js';
import { alertTexts, canRenew,forecastLine, limitName, questionReason } from './texts.js';
import { updateNews } from './updates.js';
import { when } from './when.js';

/**
 * What the status line and the plugin show, for any program to show its own way: every account's use, how
 * long all of them last, and what the person should be told. Read from the last readings; `bringUpToDate`
 * makes them new. It holds no token and no email.
 */
const limit = (name, { used, resets }) => ({ limit: name, used: Math.round(used * 10) / 10, resets: resets ?? null });

function claudeAccount({ name, active, refused, full, week, fiveHour, models, offers, loginEndsAt, readAt, problem }, ranked) {
  const reason = refused ?? (full ? 'full' : ranked?.reason === 'login' ? 'login-ending' : null);
  return {
    agent: 'Claude',
    name,
    active,
    usable: reason === null,
    reason,
    limits: [
      ...(week ? [limit('weekly', week)] : []),
      ...(fiveHour ? [limit('5-hour', fiveHour)] : []),
      ...models.map((model) => limit(model.name, model)),
    ],
    offers,
    loginEndsAt,
    readAt,
    problem,
  };
}

function agentAccount({ name, windows = [], allowed, freeResets, readAt, problem }, now) {
  const limits = windows.map((window) => {
    // An unused limit starts with the next use, so its reset is not a date yet.
    const over = window.resets !== null && window.resets <= now;
    const label = `${window.limit ? `${window.limit} ` : ''}${limitName(window.minutes)}`;
    return limit(label, { used: over ? 0 : window.used, resets: over || window.used === 0 ? null : window.resets });
  });
  const reason = limits.length === 0 ? 'not-read' : allowed === false ? 'full' : null;
  return {
    agent: name,
    name: null,
    active: true,
    usable: reason === null,
    reason,
    limits,
    offers: freeResets?.count > 0 ? [{ kind: 'free-reset', count: freeResets.count, until: freeResets.firstEnds ?? null }] : [],
    loginEndsAt: null,
    readAt: readAt ?? null,
    problem: problem ?? null,
  };
}

/**
 * What the person should be told now, the most pressing first, each `{ id, kind, level, account, text, action }`:
 * `level` is `urgent` (nothing works, or soon), `warn` or `info`. `id` stays the same while the warning does, so a
 * program shows it once, and changes when it gets more pressing. `action` is the tool that settles it once the
 * person agrees, as `{ tool, arguments }`, null where only the person can.
 */
export function warningsOf(paths, now = Math.floor(Date.now() / 1000)) {
  const { question, hold, logins, offers, moved } = alertTexts(alerts(paths, now * 1000));
  const news = updateNews(paths, now * 1000);
  const warning = (kind, level, account, text, { mark = '', action = null } = {}) => ({
    id: [kind, account, mark].filter(Boolean).join(':'), kind, level, account, text, action,
  });
  return [
    ...(question ? [warning('question', 'urgent', question.name, `${questionReason(question, now)} Ask the person which account to use.`)] : []),
    ...(hold ? [warning('no-quota', 'urgent', null, hold.text)] : []),
    ...logins
      .map(({ name, level, lane, text }) =>
        warning(lane ? 'lane-login' : 'login', level === 'warn' ? 'warn' : 'urgent', name, text, {
          mark: level,
          action: canRenew ? { tool: 'renew_login', arguments: { account: name, lane: Boolean(lane) } } : null,
        }),
      )
      .sort((a, b) => (b.level === 'urgent') - (a.level === 'urgent')),
    ...offers.map(({ account, full, text }) => warning('free-reset', 'warn', account, text, { mark: full ? 'full' : 'ending' })),
    ...(moved ? [warning('switched', 'info', moved.to, moved.text, { mark: moved.at })] : []),
    ...(news ? [warning('update', 'info', null, news.text, { mark: `${news.version}:${news.state}`, action: news.state === 'installed' ? null : { tool: 'update', arguments: {} } })] : []),
  ];
}

/** `agents: false` leaves out the other agents, whose programs would have to be started. */
export async function statusReport(paths, { now = Math.floor(Date.now() / 1000), agents = true } = {}) {
  const others = agents ? await refreshAgents(paths) : [];
  const outlook = rotationOutlook(paths, now);
  const claude = fuelReport(paths, { now }).accounts.map((account) =>
    claudeAccount(account, outlook?.accounts.find(({ name }) => name === account.name)),
  );
  const live = claude.find(({ active }) => active);
  const forecast = outlook?.forecast ?? null;
  const [first] = live?.limits ?? [];
  const use = live ? `${live.name}${first ? `: ${first.limit} ${Math.round(first.used)}%, resets ${when(first.resets)}` : ''}.` : null;
  return {
    summary: [use, forecastLine(forecast)].filter(Boolean).join(' ') || 'No account has been read yet.',
    accounts: [...claude, ...others.map((other) => agentAccount(other, now))],
    pace: forecast?.rate > 0 ? { using: forecast.rate, lasts: forecast.allowed, stopsAt: forecast.runsOutAt, backAt: forecast.resumesAt } : null,
    warnings: warningsOf(paths, now),
  };
}
