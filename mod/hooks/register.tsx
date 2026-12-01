import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { BandView, Phase, VoiceSession } from '../types'

// Where listener/ lives: beside the mod folder when loaded from the repo
// (CLAUDE_CODE_PLUGIN_DIRS=<repo>/mod), else $VOICE_WAKE_LISTENER_DIR.
const BUSY_RETRY_MS = 30_000
const HEARTBEAT_MS = 5_000
const STALE_MS = 20_000 // a session not heard from this long counts as closed
const ACK_MS = 4_000 // a chosen session that has not taken voice this long: it goes to the mic's session
const PANE = 'voice-sessions'
// Voice prompts are sent with this mark; the system prompt asks Claude to end
// the reply to such a prompt with a SPEAK line, which the listener reads aloud.
const VOICE_MARK = '🎙'
const SPEAK = '🔊'
const SPEECH_RULE = `Voice replies: a user message that starts with ${VOICE_MARK} was dictated by voice, and one line of your reply to it is read aloud by an English text-to-speech voice when the reply is done. For such messages only, begin your final reply (the text after your last tool call) with one line: "${SPEAK} " followed by one short plain-English sentence (at most 50 words) giving the outcome or the answer. Write that line in English only, never in Russian or any other language, even when the person and the rest of the reply use another language: the voice can only read English. No markdown, code, file paths or URLs in that line. Never add it to messages without ${VOICE_MARK}.`

const phase = atom({ plugin: 'voice-wake', key: 'phase' } as const, 'off', { shape: 'phase-1' })
const sessions = atom({ plugin: 'voice-wake', key: 'sessions' } as const, [], { shape: 'sessions-4' })
const view = atom({ plugin: 'voice-wake', key: 'view' } as const, { said: '', err: '', elapsed: 0 }, { shape: 'view-2' })

const STATUS: Record<Phase, string> = {
  off: '🎙 off',
  loading: '🎙 loading…',
  listening: '🎙 listening',
  recording: '🎙 ● запись',
  transcribing: '🎙 распознаю…',
  speaking: '🔊 говорю…',
  busy: '🎙 busy (другой сеанс)',
  restarting: '🎙 restarting…',
  error: '🎙 error',
  'not-installed': '🎙 not installed',
}

// A listener line. `cmd` comes from a voice command (no end word): «Клод, какая сессия»
// (which), «Клод, сессия три» (session, n), «Клод, сотри» (clear the prompt box).
// `said` comes with status "speaking": the line the listener speaks now.
type Line = { text?: string; submit?: boolean; status?: string; said?: string; stop?: boolean; cmd?: 'which' | 'session' | 'clear'; n?: number }
// What each session writes about itself into listener/sessions/<id>.json.
type Entry = {
  id: string
  folder: string
  label: string
  seen: number
  project?: string
  branch?: string
  since?: number // when the session first wrote here
  n?: number // its number in every list and in speech, kept for good (`ownNumber`)
  closed?: boolean
}

let child: AsyncGenerator<unknown, unknown> | undefined
let runningTurn: string | undefined // the main loop's turn in progress, for «Клод стоп»
let dir: string | undefined // the listener folder
let selfId = ''
let label = ''
let since = 0
let num = 0 // this session's number (Entry.n)
let recTimer: { cancel: () => void } | undefined // ticks the recording's time on the band
let inboxSeen: number | undefined // seq of the last inbox message taken here

// Sessions find each other through files in listener/sessions/ (the mod API
// has no way to list sessions, and session.send would reach the other session
// as a peer's message, not as the person's prompt):
//   <id>.json   each session's heartbeat (folder, last prompt, time)
//   <id>.inbox  the last message routed to it: { seq, text, submit }
//   <id>.ack    the seq it took; none within ACK_MS and the sender delivers it itself
//   target      the id chosen in the pane; empty or stale = the shown session (below)
//   owner       the session whose listener holds the mic
//   focused     the session Claude Desktop shows; the listener writes it (and
//               drops `target` when another session is put on screen)
//   desktop-ids.json  { session id: Desktop's local_ id }, to open one in Desktop
//   say/<ms, 13 digits>-<id>.json  a line to speak, { text, n? }: any session queues,
//               the mic's listener speaks them oldest first and deletes them
// ponytail: $.fs cannot delete, so files of closed sessions stay (a few hundred bytes each).
const reg = () => `${dir}/sessions`

async function readJson<T>($: EngineInterface, path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await $.fs.read(path)) as T
  } catch {
    return undefined
  }
}

async function readTarget($: EngineInterface) {
  return (await $.fs.read(`${reg()}/target`).catch(() => '')).trim()
}

async function aliveEntries($: EngineInterface): Promise<Entry[]> {
  const now = await $.clock.now()
  const files = await $.fs.list(reg()).catch(() => [])
  const entries = await Promise.all(
    files.filter(f => f.name.endsWith('.json')).map(f => readJson<Entry>($, `${reg()}/${f.name}`)),
  )
  return entries.filter((e): e is Entry => !!e && !e.closed && now - e.seen < STALE_MS)
}

/** Where voice goes: the session chosen in the pane, else the one Claude Desktop
 * shows (the listener reads that from Desktop's log), else the mic's session.
 * A choice or a shown session without the mod running falls through. */
async function voiceTarget($: EngineInterface) {
  const [alive, chosen, focused, owner] = await Promise.all([
    aliveEntries($),
    readTarget($),
    $.fs.read(`${reg()}/focused`).then(t => t.trim(), () => ''),
    $.fs.read(`${reg()}/owner`).then(t => t.trim(), () => ''),
  ])
  const isAlive = (id: string) => !!id && alive.some(e => e.id === id)
  const shown = isAlive(focused) ? focused : ''
  const target = isAlive(chosen) ? chosen : shown || owner
  return { alive, target, owner, shown }
}

async function refreshSessions($: EngineInterface) {
  if (!dir) return
  const { alive, target, owner, shown } = await voiceTarget($)
  // By number: the same in every session's list, in speech and in /claude-voice-to.
  const order = alive.sort((a, b) => (a.n ?? 0) - (b.n ?? 0) || a.id.localeCompare(b.id))
  const names = order.map(where)
  const list: VoiceSession[] = order.map(e => ({
    id: e.id,
    n: e.n ?? 0, // ponytail: 0 for a session still on a mod without numbers, until it restarts
    // Two sessions on the same branch: tell them apart by their id.
    name: names.indexOf(where(e)) === names.lastIndexOf(where(e)) ? where(e) : `${where(e)} (${e.id.slice(0, 4)})`,
    isSelf: e.id === selfId,
    isTarget: e.id === target,
    hasMic: e.id === owner,
    isShown: e.id === shown,
  }))
  await update($, sessions, () => list)
}

/** How a session is named everywhere: `project · branch`, the branch left out when unknown. */
const where = (s: { project?: string; folder: string; branch?: string }) =>
  [s.project || s.folder, (s.branch ?? '').replace(/^claude\//, '')].filter(Boolean).join(' · ')

/** The repository's name (a worktree's main checkout, not the worktree folder)
 * and the checked-out branch, read from .git/HEAD; '' where unknown. */
async function gitInfo($: EngineInterface, cwd: string) {
  const repo = await $.session.repo().catch(() => null)
  const project = (repo?.root ?? cwd).split(/[\\/]/).filter(Boolean).pop() ?? ''
  let head = await $.fs.read(`${cwd}/.git/HEAD`).catch(() => '')
  if (!head) {
    // A worktree's .git is a file: "gitdir: <its folder in the main .git>".
    const gitdir = (await $.fs.read(`${cwd}/.git`).catch(() => '')).match(/^gitdir:\s*(.+)$/m)?.[1]?.trim()
    if (gitdir) {
      const abs = /^([a-zA-Z]:)?[\\/]/.test(gitdir) ? gitdir : `${cwd}/${gitdir}`
      head = await $.fs.read(`${abs}/HEAD`).catch(() => '')
    }
  }
  const branch = head.match(/^ref: refs\/heads\/(.+)$/m)?.[1]?.trim() ?? head.trim().slice(0, 7)
  return { project, branch }
}

/** This session's number, kept for good (a reload or a Desktop restart reads it back),
 * unless another live session holds it: of two that took one number at the same
 * instant, the one started later yields. A new or yielding session takes one past the
 * highest live number, so a live session's number never changes under it. */
async function ownNumber($: EngineInterface) {
  const others = (await aliveEntries($)).filter(e => e.id !== selfId)
  const earlier = (e: Entry) => (e.since ?? 0) < since || ((e.since ?? 0) === since && e.id < selfId)
  if (num && !others.some(e => e.n === num && earlier(e))) return num
  return Math.max(0, ...others.map(e => e.n ?? 0)) + 1
}

async function heartbeat($: EngineInterface, closed = false) {
  if (!dir) return
  const cwd = await $.session.cwd()
  const folder = cwd.split(/[\\/]/).filter(Boolean).pop() ?? ''
  if (!closed) num = await ownNumber($)
  const entry: Entry = { id: selfId, folder, label, seen: await $.clock.now(), since, n: num, ...(await gitInfo($, cwd)) }
  await $.fs.write(`${reg()}/${selfId}.json`, JSON.stringify(closed ? { ...entry, closed } : entry))
  if (!closed) await refreshSessions($)
}

/** Send voice to session `id` and put it on screen in Claude Desktop. Choosing
 * the default (the shown session, else the mic's) clears the choice. */
async function select($: EngineInterface, id: string) {
  if (!dir) return
  const { shown, owner } = await voiceTarget($)
  await $.fs.write(`${reg()}/target`, id === (shown || owner) ? '' : id)
  if (id !== shown) await openInDesktop($, id)
  await refreshSessions($)
}

/** Open a session in Claude Desktop by its link; its Desktop id comes from the
 * listener's reading of Desktop's log. Unknown (no listener, an old log): nothing. */
async function openInDesktop($: EngineInterface, id: string) {
  const desktopId = (await readJson<Record<string, string>>($, `${reg()}/desktop-ids.json`))?.[id]
  if (!desktopId || !/^local_[\w-]+$/.test(desktopId)) return
  const proc = $.process.spawn({ argv: ['cmd', '/c', 'start', '', `claude://claude.ai/epitaxy/${desktopId}`] })
  // ponytail: a failed start (no claude:// handler) is only logged; the choice still holds.
  void (async () => {
    try {
      for await (const _ of proc);
    } catch (err) {
      $.ui.log(`voice-wake: could not open the session: ${String(err)}`)
    }
  })()
}

async function checkInbox($: EngineInterface) {
  if (!dir) return
  const msg = await readJson<Line & { seq: number }>($, `${reg()}/${selfId}.inbox`)
  const seq = msg?.seq ?? 0
  // A new session takes nothing that was waiting before it started.
  if (inboxSeen === undefined) inboxSeen = seq
  if (!msg || seq <= inboxSeen) return
  inboxSeen = seq
  // Too late: the sender has already put it in its own session.
  if ((await $.clock.now()) - seq > ACK_MS) return
  await $.fs.write(`${reg()}/${selfId}.ack`, String(seq))
  await deliver($, msg)
}

async function setPhase($: EngineInterface, p: Phase) {
  $.ui.status(STATUS[p])
  recTimer?.cancel()
  recTimer = undefined
  if (p === 'recording') {
    // The band counts the recording's seconds.
    await update($, view, v => ({ ...v, elapsed: 0 }))
    recTimer = $.clock.every(1_000, () => void update($, view, v => ({ ...v, elapsed: v.elapsed + 1 })))
  }
  await update($, phase, () => p)
}

async function listenerDir($: EngineInterface): Promise<string | undefined> {
  const fallback = await $.env.get('VOICE_WAKE_LISTENER_DIR')
  for (const d of [`${$.plugin.root}/../listener`, fallback]) {
    if (!d) continue
    const st = await $.fs.stat(`${d}/.venv/Scripts/python.exe`).catch(() => undefined)
    if (st) return d
  }
  return undefined
}

async function isEnabled($: EngineInterface) {
  return (await $.store.get('enabled')) !== false
}

/** The reply's spoken line (the last SPEAK line, wherever it stands), as plain text, or undefined.
 * A line in Cyrillic is not spoken: the English voice turns it into noise. */
function spokenLine(answer: string): string | undefined {
  const lines = answer.split('\n').filter(l => l.trim().startsWith(SPEAK))
  const last = lines.at(-1)?.trim().slice(SPEAK.length).replace(/[*_`#>]/g, '').trim()
  return last && !/[Ѐ-ӿ]/.test(last) ? last : undefined
}

/** A voice prompt the engine did not take (a Stop pressed while it waited, a
 * limit): put it back in the box so it is not lost, and say so. */
async function giveBack($: EngineInterface, text: string, why: string) {
  const box = await $.prompt.read()
  await $.prompt.fill({ text: [box.text.trim(), text].filter(Boolean).join(' '), mode: 'replace' })
  $.ui.toast(`🎙 Не отправилось (${why}): текст в поле ввода, нажми Enter`)
  $.ui.log(`voice-wake: prompt dropped: ${why}`)
}

/** Queue `text` for the mic's listener to speak, after the lines queued before it (see
 * `reg`). `named`: the listener says "Session n: " first, when more than one session is open. */
async function queueSpeech($: EngineInterface, text: string, named: boolean) {
  if (!dir || !(await isEnabled($))) return
  const at = String(await $.clock.now()).padStart(13, '0')
  const many = named && (await aliveEntries($)).length > 1
  await $.fs.write(`${reg()}/say/${at}-${selfId}.json`, JSON.stringify(many ? { text, n: num } : { text }))
}

/** Have the mic's listener say `text`; a toast too, for when speech is off. */
async function sayAloud($: EngineInterface, text: string) {
  $.ui.toast(`🎙 ${text}`)
  await queueSpeech($, text, false)
}

/** «Клод, какая сессия» and «Клод, сессия n»: the numbers are the sessions pane's. */
async function voiceCommand($: EngineInterface, line: Line) {
  await refreshSessions($)
  const list = await read($, sessions)
  const spoken = (s: VoiceSession) => s.name.replace(/ · /g, ', ')
  if (line.cmd === 'which') {
    const t = list.find(s => s.isTarget)
    return sayAloud($, t ? `Voice goes to session ${t.n}, ${spoken(t)}.` : 'Voice goes to this session.')
  }
  const n = line.n ?? 0
  const chosen = list.find(s => s.n === n)
  if (!chosen) return sayAloud($, `There is no session ${n}. Open sessions: ${list.map(s => s.n).join(', ')}.`)
  await select($, chosen.id)
  return sayAloud($, `Session ${n}, ${spoken(chosen)}.`)
}

async function deliver($: EngineInterface, line: Line) {
  if (line.cmd === 'clear') {
    await $.prompt.fill({ text: '', mode: 'replace' })
    return
  }
  if (line.stop) {
    if (!runningTurn) return
    await $.turn.abort({ turnId: runningTurn }).catch(() => undefined) // it may have just ended
    $.ui.toast('🎙 Остановлено')
    return
  }
  const spoken = line.text?.trim() ?? ''
  const box = await $.prompt.read()
  if (line.submit) {
    // Send what was dictated before (inserted, unsent) together with this phrase.
    const full = [box.text.trim(), spoken].filter(Boolean).join(' ')
    if (!full) return
    if (box.text) await $.prompt.fill({ text: '', mode: 'replace' })
    // Not awaited: a prompt sent while Claude works waits for the turn to end,
    // and the listener's next lines («Клод стоп») must not wait with it.
    void $.prompt.submit({ text: `${VOICE_MARK} ${full}`, asUser: true }).then(
      r => r.drop !== undefined && giveBack($, full, r.drop),
      err => giveBack($, full, String(err)),
    )
    return
  }
  if (!spoken) return
  const before = box.text.slice(0, box.cursor)
  const sep = before && !/\s$/.test(before) ? ' ' : ''
  const filled = await $.prompt.fill({ text: sep + spoken, mode: 'insert' })
  if (!filled.isFilled) $.ui.toast(`🎙 не вставилось (${filled.refusal ?? 'unknown'}): ${spoken}`)
}

/** Deliver here, or to the session voice goes to (`voiceTarget`). */
async function route($: EngineInterface, line: Line) {
  const { alive, target } = await voiceTarget($)
  if (target && target !== selfId) {
    const entry = alive.find(e => e.id === target)
    if (entry) {
      const seq = await $.clock.now()
      await $.fs.write(`${reg()}/${target}.inbox`, JSON.stringify({ seq, ...line }))
      // No ack in time (the session hangs, an old mod there): deliver here instead.
      $.clock.after(ACK_MS, async () => {
        if (Number(await $.fs.read(`${reg()}/${target}.ack`).catch(() => '0')) >= seq) return
        $.ui.toast(`🎙 сессия ${where(entry)} не приняла голос: текст здесь`)
        await deliver($, line)
      })
      return
    }
  }
  await deliver($, line)
}

async function run($: EngineInterface) {
  if (child || !(await isEnabled($))) return
  if (!dir) {
    await setPhase($, 'not-installed')
    $.ui.log(`voice-wake: no listener venv found; run python listener/install.py`)
    return
  }
  await setPhase($, 'loading')
  const proc = $.process.spawn({
    argv: [`${dir}/.venv/Scripts/python.exe`, '-u', `${dir}/listen.py`],
    cwd: dir,
    env: { PYTHONIOENCODING: 'utf-8' },
  })
  child = proc
  const startedAt = await $.clock.now()
  let buf = ''
  let busy = false
  let errTail = ''
  try {
    for await (const { stream, text } of proc) {
      if (stream === 'stderr') {
        errTail = (errTail + text).slice(-300)
        continue
      }
      buf += text
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const raw of lines) {
        let line: Line
        try {
          line = JSON.parse(raw)
        } catch {
          continue
        }
        if (line.status === 'ready') {
          if (dir) await $.fs.write(`${reg()}/owner`, selfId)
          await setPhase($, 'listening')
        }
        if (line.status === 'recording') await setPhase($, 'recording')
        if (line.status === 'transcribing') await setPhase($, 'transcribing')
        if (line.status === 'speaking') {
          await update($, view, v => ({ ...v, said: line.said ?? '' }))
          await setPhase($, 'speaking')
        }
        if (line.status === 'busy') busy = true
        if (line.cmd === 'which' || line.cmd === 'session') await voiceCommand($, line)
        if (line.text !== undefined || line.stop || line.cmd === 'clear') await route($, line)
      }
    }
  } catch (err) {
    $.ui.log(`voice-wake: listener failed: ${String(err)}`)
  }
  const stoppedByUs = child !== proc
  if (child === proc) child = undefined
  if (stoppedByUs || !(await isEnabled($))) return
  if (busy) {
    // Another session owns the mic; take over once it lets go.
    await setPhase($, 'busy')
    $.clock.after(BUSY_RETRY_MS, () => void run($))
  } else if ((await $.clock.now()) - startedAt > 60_000) {
    // It ran a while, then died (killed, a crash mid-session): start it again.
    // ponytail: a listener that dies every minute restarts forever; cap it if that happens.
    await setPhase($, 'restarting')
    $.clock.after(5_000, () => void run($))
  } else {
    // The band shows the last line of stderr: usually the cause (no mic, no model).
    const err = errTail.trim().split('\n').at(-1)?.trim() ?? ''
    await update($, view, v => ({ ...v, err }))
    await setPhase($, 'error')
    $.ui.log(`voice-wake: listener exited. ${errTail.trim()}`)
  }
}

async function setEnabled($: EngineInterface, enable: boolean) {
  await $.store.set('enabled', enable)
  if (enable) return run($)
  const proc = child
  child = undefined
  void proc?.return(undefined)
  await setPhase($, 'off')
}

async function send($: EngineInterface, cmd: 'dictate' | 'stop') {
  if (dir) await $.fs.write(`${dir}/cmd`, cmd)
}

/** /claude-voice, -on, -off: the setting is shared by every session. */
async function toggle($: EngineInterface, enable: boolean) {
  void setEnabled($, enable)
  return enable
    ? { text: 'Голосовой ввод включён: скажи «Клод приём», сообщение и «приём» в конце.' }
    : { text: 'Голосовой ввод выключен (во всех сеансах).' }
}

const openPane = ($: EngineInterface) => $.ui.open({ id: PANE, title: 'Голосовой ввод: сессии' })

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({ name: 'claude-voice', description: 'Голосовой ввод «Клод приём»: включить / выключить' })
    await $.command.register({ name: 'claude-voice-on', description: 'Голосовой ввод: включить во всех сеансах' })
    await $.command.register({ name: 'claude-voice-off', description: 'Голосовой ввод: выключить во всех сеансах (микрофон, речь)' })
    await $.command.register({
      name: 'claude-voice-to',
      description: 'Куда идёт голосовой ввод: без аргумента — список сессий, с номером — выбрать',
      argumentHint: '[номер сессии]',
    })
    dir = await listenerDir($)
    selfId = await $.session.id()
    if (dir) {
      const old = await readJson<Entry>($, `${reg()}/${selfId}.json`)
      label = old?.label ?? ''
      since = old?.since ?? (await $.clock.now())
      num = old?.n ?? 0 // a reload keeps its number
      await heartbeat($)
      await checkInbox($) // marks what waits there as seen
      $.clock.every(HEARTBEAT_MS, () => void heartbeat($))
      $.clock.every(1_000, () => void checkInbox($))
    }
    if (await isEnabled($)) void run($)
    else await setPhase($, 'off')
    return started
  })

  on('session.end', async ($, e, next) => {
    await heartbeat($, true).catch(() => undefined)
    return next(e)
  })

  // Ask for a short English line to speak on voice prompts. Always in the prompt
  // (not only on voice turns) so the system prompt stays cached.
  on('prompt.compose', async ($, e, next) => {
    const r = await next(e)
    return { ...r, sections: [...r.sections, { id: 'voice-wake:speech', text: SPEECH_RULE, scope: 'session' as const }] }
  })

  // The main loop's reply ended: queue its spoken line, named by this session's
  // number (whichever session's listener holds the mic speaks it).
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) runningTurn = e.turnId
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (!e.agentId && e.turnId === runningTurn) runningTurn = undefined
    const r = await next(e)
    const say = e.reason === 'answer' && !e.agentId ? spokenLine(e.answer) : undefined
    if (say) await queueSpeech($, say, true)
    return r
  })

  // The last prompt names the session in the list.
  on('prompt.submit', async ($, e, next) => {
    label = e.text.replace(VOICE_MARK, '').replace(/\s+/g, ' ').trim().slice(0, 60) || label
    return next(e)
  })

  on('command.run', { command: 'claude-voice' }, async $ => toggle($, !(await isEnabled($))))
  on('command.run', { command: 'claude-voice-on' }, async $ => toggle($, true))
  on('command.run', { command: 'claude-voice-off' }, async $ => toggle($, false))

  on('command.run', { command: 'claude-voice-to' }, async ($, e) => {
    await refreshSessions($)
    const list = await read($, sessions)
    const n = Number.parseInt(e.args.trim(), 10)
    if (Number.isNaN(n)) {
      void openPane($)
      const tags = (s: VoiceSession) => [s.isSelf && 'эта', s.isShown && 'на экране', s.hasMic && 'микрофон'].filter(Boolean).join(', ')
      return {
        text:
          list.map(s => `${s.n}. ${s.name}${tags(s) ? ` (${tags(s)})` : ''}${s.isTarget ? ' ← голос сюда' : ''}`).join('\n') ||
          'Нет сессий с модом.',
      }
    }
    const chosen = list.find(s => s.n === n)
    if (!chosen) return { text: `Нет сессии №${n}. Открыты: ${list.map(s => s.n).join(', ')}.` }
    await select($, chosen.id)
    return { text: `Голосовой ввод теперь идёт в: ${chosen.name}` }
  })

  // The sessions pane, by number: the one /claude-voice-to and «Клод, сессия n» take,
  // and the hotkey up to 9.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const list = await read($, sessions)
    return (
      <Box flexDirection="column" gap={1}>
        <Text bold dimColor>
          Куда идёт голос
        </Text>
        <Box flexDirection="column">
          {list.map(s => (
            <Button
              key={s.id}
              hotkey={s.n >= 1 && s.n <= 9 ? String(s.n) : undefined}
              variant={s.isTarget ? 'primary' : undefined}
              onPress={() => void select($, s.id)}
            >
              {s.isTarget ? '✓ ' : '   '}
              {`${s.n}. ${s.name} `}
              <Text dimColor>
                {[s.isSelf ? 'эта' : '', s.isShown ? 'на экране' : '', s.hasMic ? '🎙 микрофон' : ''].filter(Boolean).join(' · ')}
              </Text>
            </Button>
          ))}
        </Box>
        {list.length === 0 && <Text dimColor>Нет сессий с модом.</Text>}
        <Text dimColor>
          Голос идёт в сессию на экране Claude Desktop. Выбор здесь открывает сессию и держится, пока не переключишься
          на другую. Номер = /claude-voice-to n или «Клод, сессия n».
        </Text>
      </Box>
    )
  })

  // The band above the prompt: one frame for every state — what the listener
  // does, where voice goes (always), the main button, «Выключить» last and dim.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    const p = await read($, phase)
    const list = await read($, sessions)
    const v = await read($, view)
    const target = list.find(s => s.isTarget)
    const toPane = () => void openPane($)
    const chip = (
      <Button key="target" dimColor onPress={toPane}>
        {!target || target.isSelf ? '→ эта сессия' : `→ ${target.name}`}
      </Button>
    )
    const turnOff = <Button key="Выключить" label="Выключить" dimColor onPress={() => void setEnabled($, false)} />
    const btn = (name: string, press: () => void) => (
      <Button key={name} label={name} variant="primary" onPress={press} />
    )
    const row = (o: { title: string; hint?: string; color?: string; dim?: boolean; parts?: (typeof chip)[] }) => (
      <Box gap={1} alignItems="center">
        <Text bold={!o.dim} dimColor={o.dim} color={o.color}>
          {o.title}
        </Text>
        {o.hint ? <Text dimColor>{o.hint}</Text> : null}
        {o.parts}
      </Box>
    )
    const mmss = `${Math.floor(v.elapsed / 60)}:${String(v.elapsed % 60).padStart(2, '0')}`
    switch (p) {
      case 'listening':
        return row({ title: '🎙 Слушаю', hint: 'скажи «Клод, приём»', parts: [chip, btn('Диктовать', () => void send($, 'dictate')), turnOff] })
      case 'recording':
        return row({ title: `● Запись ${mmss}`, color: 'red', hint: 'закончи словом «приём»', parts: [chip, btn('Готово', () => void send($, 'stop'))] })
      case 'transcribing':
        return row({ title: '🎙 Распознаю', hint: 'текст появится в поле ввода', parts: [chip] })
      case 'speaking':
        return row({ title: '🔊 Говорю', hint: v.said ? `«${v.said}»` : undefined, parts: [btn('Замолчать', () => void send($, 'stop'))] })
      case 'loading':
        return row({ title: '🎙 Загружаю модели', hint: 'Vosk и Whisper, первый запуск дольше', parts: [turnOff] })
      case 'restarting':
        return row({ title: '🎙 Перезапускаю слушатель', parts: [turnOff] })
      case 'busy': {
        const mic = list.find(s => s.hasMic)
        const here = target?.isSelf ? [chip] : [btn('Голос сюда', () => void select($, selfId))]
        return row({
          title: '🎙 Микрофон у сессии',
          color: 'yellow',
          hint: mic ? mic.name : 'другого сеанса Claude',
          parts: [...here, <Button key="Выключить везде" label="Выключить везде" dimColor onPress={() => void setEnabled($, false)} />],
        })
      }
      case 'error':
        return row({ title: '🎙 Слушатель упал', color: 'red', hint: v.err || 'подробности в listener/listen.log', parts: [btn('Перезапустить', () => void setEnabled($, true))] })
      case 'not-installed':
        return row({ title: '🎙 Нужна установка', hint: 'python listener/install.py' })
      case 'off':
        return row({ title: '🎙 Голосовой ввод выключен', dim: true, parts: [<Button key="Включить" label="Включить" onPress={() => void setEnabled($, true)} />] })
    }
  })
}
