import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { env } from '@config/env'
import { buildPath, paths, readBasePath } from '@config/routes'
import { getGuestIdentity } from '@auth/guestIdentity'
import { Wordmark } from '@components/brand/Wordmark'
import { AppShell } from '@components/layout/AppShell'
import { CompanionLayout } from '@components/layout/CompanionLayout'
import { GameMusicControl } from '@components/audio/GameMusicControl'
import { Button, LinkButton } from '@components/ui/Button'
import { PictureCredit } from '@components/ui/PictureCredit'
import { PlaceholderNotice } from '@components/ui/PlaceholderNotice'
import { SharePanel } from '@components/share/SharePanel'
import { UnityStage } from '@unity/UnityStage'
import { resolveUnityBuildConfig } from '@unity/buildConfig'
import { correlateAttempt, isUsableFinishedPayload, onUnityMessage } from '@unity/bridge'
import { onPreviewMessage, preparePreview, type PreviewBoot } from '@unity/previewBridge'
import { onPreviewAttemptMessage } from '@unity/previewAttemptBridge'
import { MOCK_DEMO_ACTIVITIES } from '@api/mockTransport'
import { newId, ShareCodeSchema } from '@contracts/v1'
import type { PuzzlePicture } from '@content/puzzleLibrary'
import {
  findLibraryPicture,
  pickPictureForGameLoad,
  rotatePictureForGameLoad,
} from '@content/pictureRotation'
import { buildSampleActivityDraft, isSampleActivityId } from '@content/demoActivities'
import { usePlaySession } from './usePlaySession'
import type { ApiError } from '@api/errors'
import { useGuestActivity } from './useGuestActivity'
import { isRecoverable, linkCopy, linkStateFrom } from './linkState'
import { isModeChange, resolveSelectedMode } from './modeSelection'
import { useClientAttemptId } from './useClientAttemptId'
import { JigsawCelebration } from './JigsawCelebration'
import styles from './GuestPlayPage.module.css'

/**
 * Why the link didn't work, and whether the student can do anything about it.
 * A retry is offered only when retrying could plausibly succeed — re-running a
 * revoked link teaches a student the app is broken rather than that the link is.
 */
function LinkFailure({ error, retry }: { error: ApiError; retry: () => void }) {
  const state = linkStateFrom(error)
  const { title, body } = linkCopy(state, error)
  const recoverable = isRecoverable(state, error)

  return (
    <div role="alert">
      <h1 className={styles.companionTitle}>{title}</h1>
      <p className={styles.description}>{body}</p>
      {recoverable ? (
        <Button className={styles.retry} onClick={retry}>
          Try again
        </Button>
      ) : (
        <div className={styles.failureActions}>
          <LinkButton to={paths.guestPlayIndex}>Open Guest Play</LinkButton>
          <LinkButton to={paths.home} variant="secondary">
            Back to home
          </LinkButton>
        </div>
      )}
    </div>
  )
}

/**
 * A finished result the backend has not accepted yet.
 *
 * Ruled visible-now rather than deferred to teacher/admin reporting: a student
 * who completed an activity and whose result silently vanished has no way to
 * know, and neither has anyone else. Deliberately undramatic — the game is over
 * and nothing the student did was lost — and deliberately in the companion
 * panel, so a save problem never overlays or interrupts the stage.
 *
 * The retry is offered when the hook says it would do something. A button that
 * silently does nothing would be the same defect in a new costume.
 */
function UndeliveredResult({
  attemptId,
  retryable,
  retry,
}: {
  attemptId: string
  retryable: boolean
  retry: () => void
}) {
  return (
    <div className={styles.undelivered} role="alert">
      <h2 className={styles.undeliveredTitle}>Your finished activity isn't saved yet</h2>
      <p className={styles.undeliveredBody}>
        {retryable
          ? 'You finished — nothing is lost yet. Saving it to your teacher did not go through, so try again when the connection is back. Keep this tab open until it saves.'
          : "You finished — nothing is lost yet. Keep this tab open until it can be saved — closing or reloading it before then will lose the result."}
      </p>
      {retryable ? (
        <Button className={styles.retry} onClick={retry}>
          Try saving again
        </Button>
      ) : null}
      <p className={styles.undeliveredMeta}>attempt: {attemptId}</p>
    </div>
  )
}

/**
 * Guest Play — the distribution-critical route.
 *
 * A teacher's share link lands here. Reaching playable content requires no
 * account, no email, and no form. The Unity stage is always rendered, even
 * while the activity metadata is still loading or has failed, so the companion
 * panel can never block gameplay.
 */
export function GuestPlayPage() {
  const { activityId } = useParams<{ activityId: string }>()
  if (env.isProd && !isSampleActivityId(activityId)) {
    return (
      <AppShell>
        <main>
          <h1>We could not find that activity</h1>
          <LinkButton to={paths.guestPlayIndex}>Choose a game</LinkButton>
        </main>
      </AppShell>
    )
  }
  return <GuestActivity activityId={activityId} />
}

function GuestActivity({ activityId }: { activityId: string | undefined }) {
  const [searchParams] = useSearchParams()
  const state = useGuestActivity(activityId)
  // Minted lazily on the device; not authentication, carries no PII.
  const identity = getGuestIdentity()
  // Stable for the lifetime of this mounted page load (survives StrictMode
  // effect re-runs and bundle refetches; fresh on every reload or new mount).
  const [loadToken] = useState(() => newId())

  const bundle = state.status === 'ready' ? state.bundle : undefined
  const payloadBody = bundle?.version.payload.body as
    | { allowedPlayModes?: string[]; imageKey?: string; pictureSelection?: string }
    | undefined
  const allowedPlayModes = payloadBody?.allowedPlayModes

  /**
   * Created before boot, not inside the session effect, so Unity is handed an
   * attempt identity from its very first message — for Student Choice the
   * session does not exist until the student picks, which would otherwise
   * leave Unity with nothing to correlate against.
   */
  const { clientAttemptId, renewAttempt } = useClientAttemptId(bundle?.version.id)

  /**
   * Resolve the puzzle picture for this activity:
   * - An explicit teacher/parent choice (`?picture=<key>` or a non-rotated
   *   `imageKey` in the activity bundle) always wins.
   * - Otherwise pick once per activity page load (memoized by activity +
   *   session start key + load token) so refetches inside the same load reuse
   *   it instead of re-picking, while reloads pick a new picture avoiding
   *   recent pictures on this device.
   */
  const explicitParamPicture = findLibraryPicture(searchParams.get('picture'))
  const explicitBundlePicture =
    payloadBody?.pictureSelection === 'rotated' ? undefined : findLibraryPicture(payloadBody?.imageKey)
  const explicitPicture = explicitParamPicture ?? explicitBundlePicture
  const rotatedBundleKey = payloadBody?.imageKey
  const pictureLoadKey = bundle
    ? `${bundle.summary.id}:${clientAttemptId ?? 'pending'}:${loadToken}`
    : undefined
  const [latchedPicture, setLatchedPicture] = useState<PuzzlePicture | undefined>(undefined)

  useEffect(() => {
    setLatchedPicture(undefined)
  }, [activityId])

  useEffect(() => {
    if (!pictureLoadKey || explicitPicture) return
    setLatchedPicture(
      pickPictureForGameLoad(pictureLoadKey, { preferredKey: rotatedBundleKey }),
    )
  }, [pictureLoadKey, explicitPicture, rotatedBundleKey])

  const activePicture = explicitPicture ?? latchedPicture
  const hasExplicitPicture = Boolean(explicitPicture)
  const activePictureRef = useRef<PuzzlePicture | undefined>(activePicture)
  activePictureRef.current = activePicture
  const [completedPictureKey, setCompletedPictureKey] = useState<string | null>(null)

  useEffect(() => {
    setCompletedPictureKey(null)
  }, [activityId, activePicture?.key])

  const unityBuildConfigured = Boolean(resolveUnityBuildConfig())
  const isShareCodeRoute = Boolean(activityId && ShareCodeSchema.safeParse(activityId).success)
  const usesLibrarySamplePreview = Boolean(
    unityBuildConfigured &&
      bundle &&
      isSampleActivityId(bundle.summary.id) &&
      !isShareCodeRoute,
  )

  const [previewRetry, setPreviewRetry] = useState(0)
  const [samplePreviewState, setSamplePreviewState] = useState<
    | { status: 'idle' }
    | { status: 'preparing' }
    | { status: 'ready'; preview: PreviewBoot }
    | { status: 'error'; message: string }
  >({ status: 'idle' })

  useEffect(() => {
    if (!usesLibrarySamplePreview || !bundle || !activePicture) {
      setSamplePreviewState({ status: 'idle' })
      return
    }
    const controller = new AbortController()
    setSamplePreviewState({ status: 'preparing' })
    const previewId = `sample_${newId()}`
    const baseDraft = buildSampleActivityDraft(bundle.summary.id, activePicture)
    const draft = {
      ...baseDraft,
      config: { ...baseDraft.config, activityId: previewId },
    }
    void preparePreview(draft, previewId, controller.signal)
      .then((preview) => {
        if (!controller.signal.aborted) {
          setSamplePreviewState({ status: 'ready', preview })
        }
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          setSamplePreviewState({
            status: 'error',
            message:
              cause instanceof Error
                ? cause.message
                : 'The puzzle picture could not be prepared. Try again.',
          })
        }
      })
    return () => controller.abort()
  }, [usesLibrarySamplePreview, bundle, activePicture, previewRetry])

  /**
   * The mode this attempt is pinned to.
   *
   * One mode allowed — known immediately. Student Choice — Unity owns the
   * picker, so the web waits for `mode-selected` rather than guessing. Pinning
   * a session to a mode the student never chose is unfixable after the fact:
   * the value is immutable once set, so a teacher's mode breakdown would be
   * quietly wrong with nothing to reveal it.
   */
  const [chosenMode, setChosenMode] = useState<string | undefined>(undefined)
  const selectedPlayMode = allowedPlayModes?.length === 1 ? allowedPlayModes[0] : chosenMode

  /**
   * Read through a ref so the subscription is never torn down and rebuilt as
   * the pinned mode or the allow-list change — re-subscribing mid-handshake
   * would drop a `mode-selected` arriving in the gap.
   */
  const modeStateRef = useRef<{
    pinned: string | undefined
    allowed: readonly string[] | undefined
    attemptId: string | undefined
  }>({ pinned: undefined, allowed: undefined, attemptId: undefined })
  modeStateRef.current = {
    pinned: chosenMode,
    allowed: allowedPlayModes,
    attemptId: clientAttemptId,
  }

  useEffect(() => {
    return onUnityMessage((message) => {
      if (message.type !== 'mode-selected') return
      const { pinned, allowed, attemptId } = modeStateRef.current

      // Guard 1: a mode from a superseded boot, or with no attempt id at all,
      // must not latch — and therefore must not create a session.
      const correlation = correlateAttempt(message, { clientAttemptId: attemptId })
      if (correlation !== 'match') {
        if (!env.isProd) console.warn('[guest-play] mode-selected dropped:', correlation, message)
        return
      }

      const verdict = resolveSelectedMode(message.selectedPlayMode, pinned, allowed)

      // Only the first valid choice moves anything. Duplicates and conflicts
      // both leave the pin alone, and neither can open a second session.
      if (isModeChange(verdict)) {
        setChosenMode(verdict.mode)
      } else if (verdict.outcome !== 'ignored-duplicate' && !env.isProd) {
        // A rejection means Unity and the web disagree about this activity —
        // silent in production, loud enough to debug anywhere else.
        console.warn('[guest-play] mode-selected rejected', verdict)
      }
    })
  }, [])

  // Starts only once there is a pinned version AND a known mode.
  const session = usePlaySession({
    activityId,
    activityVersionId: bundle?.version.id,
    identity,
    selectedPlayMode,
    clientAttemptId,
    onRenewAttempt: renewAttempt,
    enabled: Boolean(bundle),
  })

  /**
   * What Unity is told at boot.
   *
   * Memoized on the identities it is built from, not the objects: a new object
   * each render would re-fire the boot effect against a running game.
   *
   * `selectedPlayMode` is sent only when the activity allows exactly one mode.
   * For Student Choice the choice does not exist yet at boot — Unity owns the
   * picker — so sending a guess would pin the session to a mode the student
   * never chose. See WEB-INVENTORY.md B-6.
   */
  const sessionId = session.status === 'active' ? session.session.id : undefined
  const activePictureKey = activePicture?.key
  const boot = useMemo(() => {
    if (!bundle) return undefined
    const rawBody = bundle.version.payload.body
    const playBundle =
      activePictureKey && rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? { ...(rawBody as Record<string, unknown>), imageKey: activePictureKey }
        : rawBody
    return {
      activityId: bundle.summary.id,
      activityVersionId: bundle.version.id,
      playBundle,
      ...(clientAttemptId ? { clientAttemptId } : {}),
      ...(selectedPlayMode ? { selectedPlayMode } : {}),
      ...(sessionId ? { sessionId } : {}),
    }
  }, [bundle, activePictureKey, sessionId, selectedPlayMode, clientAttemptId])

  /**
   * What `session-finished` is checked against. A ref for the same reason the
   * mode guard uses one: re-subscribing when the session id arrives would drop
   * a result landing in the gap.
   */
  const correlationRef = useRef<{ attemptId: string | undefined; sessionId: string | undefined }>({
    attemptId: undefined,
    sessionId: undefined,
  })
  correlationRef.current = { attemptId: clientAttemptId, sessionId }

  /**
   * `submit` through a ref, for a reason the ref above only half covered.
   *
   * `usePlaySession` returns a fresh object every render, so depending on
   * `session` re-subscribed on **every render** — not merely when the session
   * id arrived. `onUnityMessage` mints a per-subscription `eventId` deduper, so
   * the page's dedupe window was thrown away each time, and the `API_CONTRACT`
   * §WebGL bridge requirement that receivers deduplicate `eventId` was met only
   * incidentally, by `usePlaySession` refusing to submit twice from its own
   * state machine. One subscription per page, created once, keeps the window.
   */
  const submitRef = useRef(session.submit)
  submitRef.current = session.submit

  /** Handed back to Unity so it can correlate what it later emits. */
  const sessionStarted = useMemo(
    () =>
      sessionId && bundle
        ? {
            sessionId,
            activityVersionId: bundle.version.id,
            ...(clientAttemptId ? { clientAttemptId } : {}),
            ...(selectedPlayMode ? { selectedPlayMode } : {}),
          }
        : undefined,
    [sessionId, bundle, selectedPlayMode, clientAttemptId],
  )

  // Unity reports a finished game across the bridge; the web layer records it.
  // A submit failure does not interrupt the stage — the game is over — but it
  // is no longer silent either: it surfaces in the companion panel, holding the
  // result and its attempt id, with a retry. See W-13.
  useEffect(() => {
    return onUnityMessage((message) => {
      if (message.type !== 'session-finished') return

      /*
       * Guard 2: a result from a superseded boot looks identical to a real
       * one. Submitting it writes a stale attempt's numbers against the live
       * session, which is unfixable once the result is recorded.
       */
      const correlation = correlateAttempt(
        message,
        {
          clientAttemptId: correlationRef.current.attemptId,
          sessionId: correlationRef.current.sessionId,
        },
        // Stricter than the mode guard once a session exists: a completion
        // must name the exact active session. Before POST /sessions resolves,
        // the matching attempt id is the strongest correlation available and
        // usePlaySession buffers the result for that session-start race.
        { requireSession: correlationRef.current.sessionId !== undefined },
      )
      if (correlation !== 'match') {
        if (!env.isProd) console.warn('[guest-play] session-finished dropped:', correlation, message)
        return
      }

      // A known type can still be malformed. Without this a missing metric
      // reaches submitResult as `undefined` and is recorded as a real result.
      if (!isUsableFinishedPayload(message)) {
        if (!env.isProd) console.warn('[guest-play] session-finished malformed', message)
        return
      }

      if (activePictureRef.current) {
        setCompletedPictureKey(activePictureRef.current.key)
      }

      void submitRef.current({
        status: 'completed',
        durationMs: message.durationMs,
        questionsAnswered: message.questionsAnswered,
        questionsCorrect: message.questionsCorrect,
        piecesPlaced: message.piecesPlaced,
        piecesTotal: message.piecesTotal,
        completedAt: new Date().toISOString(),
      })
    })
  }, [])

  const canRotateSamplePicture = Boolean(
    state.status === 'ready' &&
      isSampleActivityId(state.bundle.summary.id) &&
      !hasExplicitPicture &&
      pictureLoadKey,
  )

  function handleNextPicture() {
    if (!pictureLoadKey) return
    setLatchedPicture(
      rotatePictureForGameLoad(pictureLoadKey, {
        excludeKey: activePicture?.key,
      }),
    )
  }

  const samplePreviewRequestId =
    samplePreviewState.status === 'ready' ? samplePreviewState.preview.requestId : undefined

  useEffect(() => {
    if (!samplePreviewRequestId) return
    let activeAttempt = 0
    const stopAttempts = onPreviewAttemptMessage((message) => {
      if (message.requestId !== samplePreviewRequestId) return
      if (message.type === 'preview-attempt-ready' && message.attempt > activeAttempt) {
        activeAttempt = message.attempt
        setCompletedPictureKey(null)
      } else if (
        message.type === 'preview-attempt-finished' &&
        activeAttempt > 0 &&
        message.attempt === activeAttempt &&
        activePictureRef.current
      ) {
        setCompletedPictureKey(activePictureRef.current.key)
      }
    })
    const stopLegacy = onPreviewMessage((message) => {
      if (message.requestId !== samplePreviewRequestId) return
      if (message.type === 'preview-finished' && activePictureRef.current) {
        setCompletedPictureKey(activePictureRef.current.key)
      } else if (message.type === 'preview-error') {
        setCompletedPictureKey(null)
      }
    })
    return () => {
      stopAttempts()
      stopLegacy()
    }
  }, [samplePreviewRequestId])

  const completedCredit =
    completedPictureKey && activePicture && completedPictureKey === activePicture.key ? (
      <aside className={styles.completionCredit} aria-label="Picture credit">
        <PictureCredit picture={activePicture} />
      </aside>
    ) : null

  function renderStage() {
    if (state.status === 'error') return null
    if (usesLibrarySamplePreview) {
      if (samplePreviewState.status === 'ready') {
        return (
          <div className={styles.stageWrap}>
            <JigsawCelebration
              key={`celebrate:${samplePreviewState.preview.requestId}`}
              previewRequestId={samplePreviewState.preview.requestId}
              picture={activePicture}
              onNextPicture={canRotateSamplePicture ? handleNextPicture : undefined}
            />
            {completedCredit}
            <UnityStage
              key={samplePreviewState.preview.requestId}
              audience="student"
              preview={samplePreviewState.preview}
              previewAttempts
              hideFullscreenControl
            />
          </div>
        )
      }
      if (samplePreviewState.status === 'error') {
        return (
          <div role="alert" className={styles.centeredInner}>
            <h2 className={styles.companionTitle}>The puzzle picture could not load</h2>
            <p className={styles.description}>{samplePreviewState.message}</p>
            <Button onClick={() => setPreviewRetry((n) => n + 1)}>Try again</Button>
          </div>
        )
      }
      return (
        <div role="status" className={styles.centeredInner}>
          <p className={styles.description}>Preparing puzzle picture…</p>
        </div>
      )
    }
    if (
      unityBuildConfigured &&
      (state.status === 'idle' || state.status === 'loading') &&
      isSampleActivityId(activityId)
    ) {
      return (
        <div role="status" className={styles.centeredInner}>
          <p className={styles.description}>Choosing a fresh puzzle picture…</p>
        </div>
      )
    }
    return (
      <div className={styles.stageWrap}>
        <JigsawCelebration
          clientAttemptId={clientAttemptId}
          sessionId={sessionId}
          picture={activePicture}
          onNextPicture={canRotateSamplePicture ? handleNextPicture : undefined}
        />
        {completedCredit}
        <UnityStage
          audience="student"
          hideFullscreenControl
          {...(activityId ? { activityId } : {})}
          {...(boot ? { boot } : {})}
          {...(sessionStarted ? { sessionStarted } : {})}
        />
      </div>
    )
  }

  return (
    <AppShell fill contained={false} hideHeader>
      <CompanionLayout
        companionLabel="Activity context"
        defaultCollapsed
        fullscreenControl
        barLead={
          <Link to={paths.home} className={styles.barBrand} aria-label={`${env.appName} home`}>
            <Wordmark showStudios={false} />
          </Link>
        }
        /*
         * A student who collapsed the panel would otherwise never learn their
         * result failed to save — the notice would render into a hidden region
         * and the app would be silent again, one layer further out. Opening the
         * panel is the least the app can do and the most it should: no overlay
         * on the stage, no focus taken, and their preference comes back the
         * moment the result is delivered. See W-15.
         *
         * Keyed on `resultHeld`, not the status: a retry leaves
         * `result-undeliverable` while it is in flight, so watching the status
         * would close the panel and re-open it on every failed retry.
         */
        reveal={session.resultHeld || state.status === 'error'}
        stageActions={
          <>
            <GameMusicControl gameId="jigsaw" />
            {state.status === 'ready' &&
          isSampleActivityId(state.bundle.summary.id) &&
          !hasExplicitPicture &&
          pictureLoadKey ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() =>
                setLatchedPicture(
                  rotatePictureForGameLoad(pictureLoadKey, {
                    excludeKey: activePicture?.key,
                  }),
                )
              }
            >
              New picture
            </Button>
          ) : null}
          </>
        }
        stage={renderStage()}
        companion={
          <>
            {state.status === 'loading' ? (
              <p className={styles.description} role="status">
                Loading activity…
              </p>
            ) : null}

            {state.status === 'error' ? <LinkFailure error={state.error} retry={state.retry} /> : null}

            {session.status === 'result-undeliverable' ? (
              <UndeliveredResult
                attemptId={session.attemptId}
                retryable={session.canRetry}
                retry={() => void session.retryDelivery()}
              />
            ) : null}

            {state.status === 'ready' ? (
              <>
                <h1 className={styles.companionTitle}>{state.bundle.summary.title}</h1>
                {state.bundle.summary.authorDisplayName ? (
                  <p className={styles.byline}>by {state.bundle.summary.authorDisplayName}</p>
                ) : null}
                <p className={styles.description}>{state.bundle.summary.description}</p>
                {/* No `title` — the heading is directly above; repeating it
                    here would just be noise on this surface. */}
                {activityId ? <SharePanel activityId={activityId} baseUrl={env.publicBaseUrl} /> : null}
              </>
            ) : null}

            <PlaceholderNotice
              label="Companion panel"
              title="Optional context lives here"
              pending={[
                'Lesson context and teacher notes',
                'Linked resources',
                'Player profile, badges, credits',
                'Collaboration tools',
              ]}
            >
              This 42% panel is optional and collapsible. Nothing here is required to play — the
              Unity stage keeps running when it is hidden.
            </PlaceholderNotice>

            <div className={styles.meta} data-puzzle-picture={activePicture?.key ?? ''}>
              {isSampleActivityId(activityId) ? <span>activity: {activityId}</span> : null}
              <span>version: {state.status === 'ready' ? state.bundle.version.id : '—'}</span>
              <span>picture: {activePicture ? activePicture.name : '—'}</span>
              <span>guest: {identity.guestToken.slice(0, 8)}… (device-local, not an account)</span>
            </div>
          </>
        }
      />
    </AppShell>
  )
}

/** Public Play entry, also useful when a teacher's link was cut short. */
export function GuestPlayIndexPage() {
  // Only offered while there is no backend. The demo lives in the mock
  // transport, so promising it against a real API would be offering an
  // activity that may not exist — a worse dead end than the one being fixed,
  // because this one looks like it works.
  const canDemo = !env.api.isConfigured
  const [shareCode, setShareCode] = useState('')
  const navigate = useNavigate()
  const candidate = shareCode.trim()
  const parsedShareCode = ShareCodeSchema.safeParse(candidate)
  // Teacher codes are case-insensitive; an activity id copied from a link is not.
  const cleanedShareCode = parsedShareCode.success ? parsedShareCode.data : candidate

  function submitShareCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!cleanedShareCode) return
    navigate(buildPath.guestPlay(cleanedShareCode))
  }

  return (
    <AppShell>
      <div className={styles.centeredInner}>
        <h1 className={styles.centeredTitle}>
          {canDemo ? 'Choose a game demo' : 'Open a class activity'}
        </h1>
        <p className={styles.centeredBody}>
          {canDemo
            ? 'Fight for the last dumpling, build a picture, reveal a mystery, or plot your way into a spaceship battle. Pick a game and read its short guide before you start.'
            : 'Use a class code from your teacher to open your activity.'}
        </p>
        {canDemo ? (
          <section className={styles.demoGrid} aria-label="Game demos">
            <article className={styles.demoCard}>
              <h2 className={styles.demoTitle}>Moon Gate: The Last Dumpling</h2>
              <p className={styles.centeredBody}>The master chef made one giant dumpling. Win three rounds and it is yours. Solo or local versus, with touch controls on phones and tablets.</p>
              <details className={styles.demoGuide}>
                <summary>How to play Moon Gate</summary>
                <ol>
                  <li>Choose Solo, Local versus or Tournament, then a difficulty.</li>
                  <li>Move with the arrow keys or the touch pad; punch, kick, grab and guard.</li>
                  <li>Two points win a round. Win three rounds to take the dumpling.</li>
                </ol>
              </details>
              <a className={styles.demoLink} href={`${readBasePath()}arcade/moon-gate/`}>Play Moon Gate</a>
            </article>
            <article className={styles.demoCard}>
              <h2 className={styles.demoTitle}>Jigsaw — Learning Puzzle</h2>
              <p className={styles.centeredBody}>Answer questions to unlock pieces, then build the picture.</p>
              <p className={styles.chooserNote}>Opens the shared puzzle chooser. Choose <strong>Learning Puzzle</strong>.</p>
              <details className={styles.demoGuide}>
                <summary>How to play Jigsaw</summary>
                <ol>
                  <li>Choose Learning Puzzle on the next screen.</li>
                  <li>Choose an answer and press Submit. Read the feedback; you can try again.</li>
                  <li>Drag an unlocked piece from the tray onto the picture. Use Rotate 45° if the piece needs turning.</li>
                  <li>Keep answering and placing pieces until the picture is complete.</li>
                </ol>
              </details>
              <LinkButton to={buildPath.guestPlay(MOCK_DEMO_ACTIVITIES[0].id)}>Open chooser for Jigsaw</LinkButton>
            </article>
            <article className={styles.demoCard}>
              <h2 className={styles.demoTitle}>Picture Reveal</h2>
              <p className={styles.centeredBody}>Answer questions to uncover the picture. Pieces reveal automatically.</p>
              <p className={styles.chooserNote}>Opens the same puzzle chooser. Choose <strong>Picture Reveal</strong>.</p>
              <details className={styles.demoGuide}>
                <summary>How to play Picture Reveal</summary>
                <ol>
                  <li>Choose Picture Reveal on the next screen.</li>
                  <li>Choose an answer and press Submit. Read the feedback and try again when needed.</li>
                  <li>Correct answers reveal the picture. There is no dragging in this mode.</li>
                </ol>
              </details>
              <LinkButton to={buildPath.guestPlay(MOCK_DEMO_ACTIVITIES[0].id)}>Open chooser for Picture Reveal</LinkButton>
            </article>
            <article className={styles.demoCard}>
              <h2 className={styles.demoTitle}>Mystery Graph: X–Y Plane</h2>
              <p className={styles.centeredBody}>Plot points to build a picture, then fly into a spaceship boss battle.</p>
              <details className={styles.demoGuide}>
                <summary>How to play Mystery Graph</summary>
                <ol>
                  <li>Move across for x, then up or down for y. Lock each requested point and follow the next line.</li>
                  <li>Complete the graph, then choose a battle difficulty.</li>
                  <li>Fly with the arrow keys, WASD or drag. Regular shots fire automatically; hold Z or Charge, then release for a charged shot.</li>
                  <li>Break the boss shield and complete the coordinate strikes. The game page includes the full controls.</li>
                </ol>
              </details>
              <a className={styles.demoLink} href={`${readBasePath()}demos/mystery-graph/`}>Open Mystery Graph</a>
            </article>
            <article className={styles.demoCard}>
              <h2 className={styles.demoTitle}>Neon Dash</h2>
              <p className={styles.centeredBody}>Tap to jump through Voltage Works. Grab prisms to charge your shield and dodge spikes and saws.</p>
              <a className={styles.demoLink} href={`${readBasePath()}arcade/neon-dash/`}>Play Neon Dash</a>
            </article>
            <article className={styles.demoCard}>
              <h2 className={styles.demoTitle}>Space Rescue</h2>
              <p className={styles.centeredBody}>Your ship has lost power. Restore it, fly the rescue run, and bring everyone home. Opens on SAL0MANder Math.</p>
              <a className={styles.demoLink} href="https://salomandermath.com/games/function-defenders/space/">Play Space Rescue</a>
            </article>
            <article className={styles.demoCard}>
              <h2 className={styles.demoTitle}>Origin Defenders</h2>
              <p className={styles.centeredBody}>Robots march on the origin. Build turrets, hold the line, and fire the laser when they swarm. Opens on SAL0MANder Math.</p>
              <a className={styles.demoLink} href="https://salomandermath.com/games/function-defenders/defense/">Play Origin Defenders</a>
            </article>
            <article className={styles.demoCard}>
              <h2 className={styles.demoTitle}>Bunker Strike</h2>
              <p className={styles.centeredBody}>Draw the right line to shield bunkers and break enemy factories. Opens on SAL0MANder Math.</p>
              <a className={styles.demoLink} href="https://salomandermath.com/games/function-defenders/bunker/">Play Bunker Strike</a>
            </article>
            <p className={styles.demoNote}>No account is needed. The Jigsaw and Picture Reveal sample uses integer-operation questions and has no cloud saves. Mystery Graph keeps graph progress in this browser; an unfinished battle restarts. The whole collection is on the <a href={`${readBasePath()}arcade/`}>Arcade page</a>.</p>
          </section>
        ) : null}
        <form className={styles.codeForm} onSubmit={submitShareCode}>
          <label className={styles.codeLabel} htmlFor="guest-share-code">
            Enter a class code
          </label>
          <p id="guest-share-code-help" className={styles.centeredBody}>
            Use the class code from your teacher or paste the missing end of the link. If you do not
            have it, ask your teacher to send the full link again.
          </p>
          <div className={styles.codeControls}>
            <input
              id="guest-share-code"
              aria-describedby="guest-share-code-help"
              className={styles.codeInput}
              value={shareCode}
              onChange={(event) => setShareCode(event.currentTarget.value)}
              autoCapitalize="none"
              autoComplete="off"
              spellCheck="false"
              inputMode="text"
            />
            <Button type="submit" disabled={!cleanedShareCode}>
              Open
            </Button>
          </div>
        </form>
        <div className={styles.entryActions}>
          <LinkButton to={paths.giftPlay} variant="secondary">
            Open a gift
          </LinkButton>
          <LinkButton to={paths.home} variant="secondary">
            Back to home
          </LinkButton>
        </div>
      </div>
    </AppShell>
  )
}
