import { useCallback, useEffect, useRef, useState } from 'react'

// ─── Types ────────────────────────────────────────────────────────────────────

type MicState    = 'prompt' | 'pending' | 'active' | 'denied'
type PlayStatus  = 'idle' | 'responding' | 'playback'
type LoadStatus  = 'ready' | 'loading' | 'playing' | 'error'
type SoundAvail  = 'checking' | 'available' | 'missing' | 'error'

// ─── Sound manifest ───────────────────────────────────────────────────────────
// Add entries here. Place files in /public/sounds/.
// url must be a browser-relative path starting with /sounds/...

type SoundEntry = { id: string; label: string; url: string; category?: string }

const SOUNDS: SoundEntry[] = [
  { id: 'kitt-voice', label: 'KITT VOICE',  url: '/sounds/kitt-voice.mp3', category: 'voice' },
  { id: 'theme',      label: 'THEME',       url: '/sounds/theme.mp3',      category: 'music' },
]

// ─── useSoundCheck ────────────────────────────────────────────────────────────
// On mount, HEAD-checks every manifest entry and logs a summary table.

function useSoundCheck(): Map<string, SoundAvail> {
  const [avail, setAvail] = useState<Map<string, SoundAvail>>(
    () => new Map(SOUNDS.map(s => [s.id, 'checking' as SoundAvail]))
  )

  useEffect(() => {
    const rows: { label: string; url: string; status: SoundAvail }[] = []

    const check = async (sound: SoundEntry) => {
      let status: SoundAvail
      try {
        const res = await fetch(sound.url, { method: 'HEAD' })
        status = res.ok ? 'available' : 'missing'
      } catch {
        status = 'error'
      }
      rows.push({ label: sound.label, url: sound.url, status })
      setAvail(prev => new Map(prev).set(sound.id, status))
    }

    Promise.all(SOUNDS.map(check)).then(() => {
      console.group('[KITT SOUNDS] Manifest validation')
      console.table(rows)
      console.groupEnd()
    })
  }, [])

  return avail
}

// ─── Slider range ─────────────────────────────────────────────────────────────

const SLIDER_MAX = 11   // both sliders snap to integer steps 0–11

// ─── Waveform shape constants ─────────────────────────────────────────────────

const WAVE_AMP  = 5
const WAVE_FREQ = 3.0

// Speed: exponential mapping so steps feel even across the range.
// Step 0 → 0.3 cyc/s (barely drifting), step 11 → 25 cyc/s (fast/energetic).
const SPEED_MIN     = 0.3
const SPEED_MAX     = 25.0
const SPEED_DEFAULT = 3    // integer step 0–11

// Maps a 0–11 step to cycles/second using an exponential curve.
// This distributes resolution more evenly — small steps feel meaningful at both ends.
const speedFromStep = (v: number): number =>
  SPEED_MIN * Math.pow(SPEED_MAX / SPEED_MIN, v / SLIDER_MAX)

// ─── Signal pipeline constants ────────────────────────────────────────────────

const NOISE_FLOOR    = 0.002
const MULT_MIN       = 2
const MULT_MAX       = 40
const ATTACK_COEFF   = 0.85   // fraction of gap closed per frame on the way up (fast, fixed)
const SNAP_THRESHOLD = 0.004  // below this, snap smoothed to 0 to guarantee clean baseline

// Decay: step 0–11 maps linearly to release coefficient.
// At 60fps: coeff 0.04 → 40% remaining after 0.5s (slow linger)
//           coeff 0.25 → <0.01% remaining after 0.5s (near-instant)
const DECAY_COEFF_MIN = 0.04
const DECAY_COEFF_MAX = 0.28
const DECAY_DEFAULT   = 6    // integer step 0–11

const decayFromStep = (v: number): number =>
  DECAY_COEFF_MIN + (v / SLIDER_MAX) * (DECAY_COEFF_MAX - DECAY_COEFF_MIN)

// ─── useKittAudio ─────────────────────────────────────────────────────────────
//
// Owns one shared AudioContext.  Audio graph:
//
//   MicStream  → MediaStreamSource → micGain  ─┐
//                                               ├→ Analyser  (RMS tick)
//   AudioEl    → MediaElementSource → audioGain ─┘
//                                    audioGain  → ctx.destination
//
// Gain switching:
//   listening → micGain=1, audioGain=0
//   playing   → micGain=0, audioGain=1
//
// This keeps the mic out of the analyser during playback (no bleed/feedback)
// and keeps playback out of the analyser when idle.

function useKittAudio() {
  const [micState,    setMicState]    = useState<MicState>('prompt')
  const [playStatus,  setPlayStatus]  = useState<PlayStatus>('idle')
  const [loadStatus,  setLoadStatus]  = useState<LoadStatus>('ready')
  const [loadError,   setLoadError]   = useState('')

  const rawRmsRef     = useRef(0)
  const playStatusRef = useRef<PlayStatus>('idle')

  const ctxRef           = useRef<AudioContext | null>(null)
  const analyserRef      = useRef<AnalyserNode | null>(null)
  const micGainRef       = useRef<GainNode | null>(null)
  const audioGainRef     = useRef<GainNode | null>(null)
  const audioElRef       = useRef<HTMLAudioElement | null>(null)
  const audioSrcCreated  = useRef(false)
  const endedHandlerRef  = useRef<(() => void) | undefined>(undefined)
  const errorHandlerRef  = useRef<((e: Event) => void) | undefined>(undefined)
  const micCleanupRef    = useRef<(() => void) | undefined>(undefined)

  // Lazy audio element — no src yet; set before each play()
  if (!audioElRef.current) {
    audioElRef.current = new Audio()
    audioElRef.current.preload = 'auto'
  }

  // ── Build shared AudioContext (idempotent) ──────────────────────────────────
  const ensureContext = useCallback(() => {
    if (ctxRef.current) return ctxRef.current

    const ctx      = new AudioContext()
    const analyser = ctx.createAnalyser()
    analyser.fftSize               = 2048
    analyser.smoothingTimeConstant = 0

    const micGain   = ctx.createGain()
    const audioGain = ctx.createGain()
    micGain.gain.value   = 1
    audioGain.gain.value = 0

    micGain.connect(analyser)
    audioGain.connect(analyser)
    audioGain.connect(ctx.destination)

    if (!audioSrcCreated.current) {
      ctx.createMediaElementSource(audioElRef.current!).connect(audioGain)
      audioSrcCreated.current = true
    }

    ctxRef.current      = ctx
    analyserRef.current = analyser
    micGainRef.current  = micGain
    audioGainRef.current = audioGain

    // RMS tick — runs for the lifetime of the context
    const buf = new Uint8Array(analyser.fftSize)
    const tick = () => {
      analyser.getByteTimeDomainData(buf)
      let sum = 0
      for (let i = 0; i < buf.length; i++) {
        const s = (buf[i] - 128) / 128
        sum += s * s
      }
      rawRmsRef.current = Math.sqrt(sum / buf.length)
      requestAnimationFrame(tick)
    }
    tick()

    return ctx
  }, [])

  // ── Enable microphone ───────────────────────────────────────────────────────
  const enableMic = useCallback(async () => {
    if (!navigator?.mediaDevices?.getUserMedia) { setMicState('denied'); return }
    if (micState === 'active' || micState === 'pending') return
    setMicState('pending')
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: false,
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, sampleRate: 48000 },
      })
      console.log('[KITT MIC]', stream.getAudioTracks()[0].getSettings())

      const ctx = ensureContext()
      await ctx.resume()
      ctx.createMediaStreamSource(stream).connect(micGainRef.current!)

      setMicState('active')
      micCleanupRef.current = () => { stream.getTracks().forEach(t => t.stop()); rawRmsRef.current = 0 }
    } catch (err) {
      console.warn('[KITT MIC] unavailable:', err)
      setMicState('denied')
    }
  }, [micState, ensureContext])

  // ── Internal: restore mic after playback ends ───────────────────────────────
  const restoreMic = useCallback(() => {
    const audioEl = audioElRef.current
    if (audioEl) {
      if (endedHandlerRef.current)  audioEl.removeEventListener('ended', endedHandlerRef.current)
      if (errorHandlerRef.current)  audioEl.removeEventListener('error', errorHandlerRef.current)
      endedHandlerRef.current = undefined
      errorHandlerRef.current = undefined
    }
    if (micGainRef.current)   micGainRef.current.gain.value   = 1
    if (audioGainRef.current) audioGainRef.current.gain.value = 0
    playStatusRef.current = 'idle'
    setPlayStatus('idle')
  }, [])

  // ── Play a sound file ───────────────────────────────────────────────────────
  const playSound = useCallback(async (file: string, mode: 'responding' | 'playback') => {
    if (playStatusRef.current !== 'idle') return
    const audioEl = audioElRef.current!

    console.log('[KITT AUDIO] playSound called — file:', file, 'mode:', mode)
    setLoadError('')
    setLoadStatus('loading')

    const ctx = ensureContext()
    await ctx.resume()
    console.log('[KITT AUDIO] AudioContext state:', ctx.state)

    if (micGainRef.current)   micGainRef.current.gain.value   = 0
    if (audioGainRef.current) audioGainRef.current.gain.value = 1

    playStatusRef.current = mode
    setPlayStatus(mode)

    // Assign src only (no .load() — setting src is sufficient to begin loading)
    audioEl.src = file
    audioEl.muted = false
    console.log('[KITT AUDIO] src set to:', audioEl.src, '— network state:', audioEl.networkState)

    const handleEnded = () => {
      console.log('[KITT AUDIO] ended')
      setLoadStatus('ready')
      restoreMic()
    }
    const handleError = (e: Event) => {
      const err = (e.target as HTMLAudioElement).error
      const msg = err ? `code ${err.code}: ${err.message}` : 'unknown error'
      console.error('[KITT AUDIO] element error:', msg)
      setLoadError(msg)
      setLoadStatus('error')
      restoreMic()
    }
    endedHandlerRef.current = handleEnded
    errorHandlerRef.current = handleError
    audioEl.addEventListener('ended', handleEnded)
    audioEl.addEventListener('error', handleError)

    try {
      console.log('[KITT AUDIO] calling play()…')
      await audioEl.play()
      console.log('[KITT AUDIO] play() resolved — duration:', audioEl.duration)
      setLoadStatus('playing')
    } catch (err) {
      console.error('[KITT AUDIO] play() rejected:', err)
      const msg = err instanceof Error ? err.message : String(err)
      setLoadError(msg)
      setLoadStatus('error')
      restoreMic()
    }
  }, [ensureContext, restoreMic])

  // ── Stop current playback ───────────────────────────────────────────────────
  const stopSound = useCallback(() => {
    if (playStatusRef.current === 'idle') return
    console.log('[KITT AUDIO] stopSound')
    const audioEl = audioElRef.current!
    audioEl.pause()
    audioEl.currentTime = 0
    setLoadStatus('ready')
    restoreMic()
  }, [restoreMic])

  useEffect(() => () => { micCleanupRef.current?.(); ctxRef.current?.close() }, [])

  return { micState, enableMic, playSound, stopSound, rawRmsRef, playStatus, loadStatus, loadError }
}

// ─── Waveform ─────────────────────────────────────────────────────────────────

interface WaveformProps {
  rawRmsRef:      React.RefObject<number>
  sensitivityRef: React.RefObject<number>
  waveSpeedRef:   React.RefObject<number>
  decayRef:       React.RefObject<number>
}

function Waveform({ rawRmsRef, sensitivityRef, waveSpeedRef, decayRef }: WaveformProps) {
  const svgRef   = useRef<SVGSVGElement>(null)
  const fgRef    = useRef<SVGPathElement>(null)
  const glowRef  = useRef<SVGPathElement>(null)
  const debugRef = useRef<HTMLDivElement>(null)
  const rafRef   = useRef<number>(0)
  const smoothed = useRef(0)

  useEffect(() => {
    const animate = (ts: number) => {
      const svg  = svgRef.current
      const fg   = fgRef.current
      const glow = glowRef.current
      if (!svg || !fg || !glow) { rafRef.current = requestAnimationFrame(animate); return }

      const W = svg.clientWidth
      const H = svg.clientHeight
      if (W === 0) { rafRef.current = requestAnimationFrame(animate); return }

      // Stage 2 — Noise floor
      const rms        = rawRmsRef.current
      const afterFloor = Math.max(0, rms - NOISE_FLOOR)

      // Stage 3 — Normalization
      const sensNorm   = sensitivityRef.current ?? 0.55
      const multiplier = MULT_MIN + sensNorm * (MULT_MAX - MULT_MIN)
      const normalized = Math.min(1, afterFloor * multiplier)

      // Stage 4 — Nonlinear expansion: f(x) = 1 − (1 − x)³
      const expanded = 1 - Math.pow(1 - normalized, 3)

      // Stage 5 — Attack / release
      // Attack coefficient is fixed (fast rise). Release coefficient comes from decayRef,
      // which is driven by the DECAY slider (step 0 = slow linger, step 11 = fast drop).
      // Snap to zero once smoothed is negligible to guarantee a clean return to baseline.
      const releaseCoeff = decayRef.current ?? decayFromStep(DECAY_DEFAULT)
      if (expanded > smoothed.current) {
        smoothed.current += (expanded - smoothed.current) * ATTACK_COEFF
      } else {
        smoothed.current += (expanded - smoothed.current) * releaseCoeff
        if (smoothed.current < SNAP_THRESHOLD) smoothed.current = 0
      }

      // Stage 6 — Visual amplitude
      const MAX_AMP  = window.innerHeight * 0.44
      const audioAmp = smoothed.current * MAX_AMP
      const A        = Math.min(WAVE_AMP + audioAmp, MAX_AMP)

      // Debug
      if (debugRef.current) {
        debugRef.current.textContent =
          `RMS ${rms.toFixed(4)}  ·  NRM ${normalized.toFixed(3)}  ·  AMP ${Math.round(A)}px`
      }

      // Render — speed driven by waveSpeedRef
      const t  = ts / 1000
      const cy = H / 2
      const φ  = t * (waveSpeedRef.current ?? 1.5) * Math.PI * 2

      const N = 200
      let d = ''
      for (let i = 0; i <= N; i++) {
        const nx  = i / N
        const x   = nx * W
        const env = Math.sin(nx * Math.PI)
        const y   = cy + env * (
          A       * Math.sin(WAVE_FREQ * nx * Math.PI * 2 + φ) +
          A * 0.2 * Math.sin(WAVE_FREQ * 2 * nx * Math.PI * 2 + φ * 1.4 + 1.1)
        )
        d += i === 0 ? `M${x.toFixed(1)},${y.toFixed(2)}` : `L${x.toFixed(1)},${y.toFixed(2)}`
      }
      fg.setAttribute('d', d)
      glow.setAttribute('d', d)

      rafRef.current = requestAnimationFrame(animate)
    }

    rafRef.current = requestAnimationFrame(animate)
    return () => cancelAnimationFrame(rafRef.current)
  }, [rawRmsRef, sensitivityRef, waveSpeedRef, decayRef])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.5rem' }}>
      <svg ref={svgRef}
        style={{ width: '100%', height: '120px', display: 'block', overflow: 'visible' }}
        aria-hidden="true"
      >
        <defs>
          <filter id="kitt-glow" x="-10%" y="-150%" width="120%" height="400%">
            <feGaussianBlur in="SourceGraphic" stdDeviation="4" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>
        <path ref={glowRef} stroke="rgba(255,42,42,0.45)" strokeWidth="3"
          fill="none" strokeLinecap="round" filter="url(#kitt-glow)" />
        <path ref={fgRef} stroke="#ff2a2a" strokeWidth="1.5"
          fill="none" strokeLinecap="round" />
      </svg>

      {/* Debug readout — remove when done tuning */}
      <div ref={debugRef} style={{
        fontSize: '0.5rem', letterSpacing: '0.12em',
        color: 'rgba(255,42,42,0.35)',
        fontFamily: "'Courier New', Courier, monospace",
      }} />
    </div>
  )
}

// ─── Shared slider styles (injected once) ─────────────────────────────────────

const SLIDER_CSS = `
  .kitt-slider {
    -webkit-appearance: none; appearance: none;
    width: 100%; height: 1px;
    background: rgba(255,42,42,0.2);
    border: none; outline: none; cursor: pointer; padding: 0;
  }
  .kitt-slider::-webkit-slider-thumb {
    -webkit-appearance: none; appearance: none;
    width: 10px; height: 10px; border-radius: 50%;
    background: #ff2a2a; box-shadow: 0 0 6px rgba(255,42,42,0.9);
    cursor: pointer; margin-top: -4px;
  }
  .kitt-slider::-moz-range-thumb {
    width: 10px; height: 10px; border-radius: 50%;
    background: #ff2a2a; box-shadow: 0 0 6px rgba(255,42,42,0.9);
    border: none; cursor: pointer;
  }
  .kitt-slider::-webkit-slider-runnable-track { height: 1px; background: rgba(255,42,42,0.2); }
  .kitt-slider::-moz-range-track             { height: 1px; background: rgba(255,42,42,0.2); }
  .kitt-select {
    -webkit-appearance: none; appearance: none;
    background: #000; color: rgba(255,42,42,0.8);
    border: 1px solid rgba(255,42,42,0.25); border-radius: 0;
    font-family: 'Courier New', Courier, monospace;
    font-size: 0.6rem; letter-spacing: 0.12em;
    padding: 0.45rem 0.5rem;
    cursor: pointer; outline: none; width: 100%;
  }
  .kitt-select option { background: #000; color: rgba(255,42,42,0.8); }
`

// ─── KittSlider ───────────────────────────────────────────────────────────────

function KittSlider({ label, value, onChange }: {
  label: string; value: number; onChange: (v: number) => void
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.5rem', flex: 1 }}>
      <span style={{ fontSize: '0.5rem', letterSpacing: '0.3em', color: 'rgba(255,42,42,0.35)' }}>
        {label} <span style={{ color: 'rgba(255,42,42,0.6)' }}>{value}</span>
      </span>
      <input type="range" min={0} max={SLIDER_MAX} step={1} value={value}
        onChange={e => onChange(Number(e.target.value))}
        className="kitt-slider" aria-label={label} />
    </div>
  )
}

// ─── SoundSelector ────────────────────────────────────────────────────────────

const AVAIL_LABEL: Record<SoundAvail, string> = {
  checking:  'CHECKING',
  available: 'FILE OK',
  missing:   'MISSING',
  error:     'LOAD ERROR',
}

function SoundSelector({ sounds, selectedId, onSelect, onPlay, onStop, isPlaying, avail }: {
  sounds:     SoundEntry[]
  selectedId: string
  onSelect:   (id: string) => void
  onPlay:     () => void
  onStop:     () => void
  isPlaying:  boolean
  avail:      Map<string, SoundAvail>
}) {
  const selected      = sounds.find(s => s.id === selectedId)
  const selectedAvail = avail.get(selectedId) ?? 'checking'
  const isOk          = selectedAvail === 'available'
  const isBad         = selectedAvail === 'missing' || selectedAvail === 'error'
  const availColor    = isBad ? 'rgba(255,80,80,0.9)' : isOk ? 'rgba(255,42,42,0.45)' : 'rgba(255,42,42,0.3)'

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', width: '100%' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
        <div style={{ flex: 1 }}>
          <select
            value={selectedId}
            onChange={e => onSelect(e.target.value)}
            className="kitt-select"
            aria-label="Select sound"
          >
            {sounds.map(s => {
              const a = avail.get(s.id) ?? 'checking'
              const prefix = a === 'missing' || a === 'error' ? '[!] ' : ''
              return <option key={s.id} value={s.id}>{prefix}{s.label}</option>
            })}
          </select>
        </div>

        <div
          onClick={isPlaying ? onStop : onPlay}
          role="button"
          aria-label={isPlaying ? 'Stop' : 'Play'}
          style={{
            fontSize: '0.6rem', letterSpacing: '0.2em',
            color: isPlaying ? 'rgba(255,42,42,0.85)' : 'rgba(255,42,42,0.5)',
            border: `1px solid ${isPlaying ? 'rgba(255,42,42,0.4)' : 'rgba(255,42,42,0.2)'}`,
            padding: '0.4rem 0.7rem',
            cursor: 'pointer',
            whiteSpace: 'nowrap',
            userSelect: 'none',
            minWidth: '3.5rem',
            textAlign: 'center',
          }}
        >
          {isPlaying ? 'STOP' : 'PLAY'}
        </div>
      </div>

      {/* Source path + availability */}
      <div style={{ fontSize: '0.45rem', letterSpacing: '0.15em', color: availColor,
        display: 'flex', gap: '0.8em', flexWrap: 'wrap' }}>
        <span>SOURCE: {selected?.url ?? '—'}</span>
        <span>STATUS: {AVAIL_LABEL[selectedAvail]}</span>
      </div>
    </div>
  )
}

// ─── Main UI ──────────────────────────────────────────────────────────────────

const SENS_DEFAULT = 6   // integer step 0–11

const STATUS_LABEL: Record<PlayStatus, string> = {
  idle:       'LISTENING',
  responding: 'RESPONDING',
  playback:   'PLAYBACK ACTIVE',
}

const MIC_HINT: Record<MicState, string> = {
  prompt:  'TAP TO ENABLE MIC',
  pending: 'INITIALIZING',
  active:  'MIC ONLINE',
  denied:  'AUDIO UNAVAILABLE',
}

export default function KittUI() {
  const { micState, enableMic, playSound, stopSound, rawRmsRef, playStatus, loadStatus, loadError } = useKittAudio()
  const avail = useSoundCheck()

  // Sensitivity — step 0–11 maps linearly to sensNorm 0–1 inside the Waveform pipeline
  const [sensitivity, setSensitivity] = useState(SENS_DEFAULT)
  const sensitivityRef = useRef(SENS_DEFAULT / SLIDER_MAX)
  const handleSensitivity = useCallback((v: number) => {
    setSensitivity(v)
    sensitivityRef.current = v / SLIDER_MAX
  }, [])

  // Wave speed — step 0–11 maps exponentially to cycles/sec via speedFromStep
  const [speed, setSpeed] = useState(SPEED_DEFAULT)
  const waveSpeedRef = useRef(speedFromStep(SPEED_DEFAULT))
  const handleSpeed = useCallback((v: number) => {
    setSpeed(v)
    waveSpeedRef.current = speedFromStep(v)
  }, [])

  // Decay — step 0–11 maps to release coefficient; low = slow linger, high = fast drop
  const [decay, setDecay] = useState(DECAY_DEFAULT)
  const decayRef = useRef(decayFromStep(DECAY_DEFAULT))
  const handleDecay = useCallback((v: number) => {
    setDecay(v)
    decayRef.current = decayFromStep(v)
  }, [])

  // Sound selection
  const [selectedId, setSelectedId] = useState(SOUNDS[0]?.id ?? '')
  const isPlaying = playStatus !== 'idle'

  const handlePlay = useCallback(() => {
    const sound = SOUNDS.find(s => s.id === selectedId)
    if (!sound) return
    console.log('[KITT SOUNDS] PLAY pressed — entry:', sound)
    playSound(sound.url, 'playback')
  }, [selectedId, playSound])

  // Keyboard
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'm' || e.key === 'M') { enableMic(); return }
      if (e.key === ' ') {
        e.preventDefault()
        // Space plays the selected sound (or stops if playing)
        if (isPlaying) stopSound()
        else handlePlay()
      }
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [enableMic, handlePlay, stopSound, isPlaying])

  return (
    <div style={{
      width: '100vw', height: '100vh', background: '#000',
      display: 'flex', flexDirection: 'column',
      alignItems: 'center', justifyContent: 'space-between',
      fontFamily: "'Courier New', Courier, monospace",
      userSelect: 'none',
    }}>
      <style>{SLIDER_CSS}</style>

      {/* Top */}
      <div style={{ paddingTop: '2rem', fontSize: '0.7rem', letterSpacing: '0.25em',
        color: '#ff2a2a', textShadow: '0 0 8px rgba(255,42,42,0.6)' }}>
        KITT 3000 // SYSTEM ONLINE
      </div>

      {/* Center — waveform */}
      <div style={{ width: '60%', maxWidth: '640px', minWidth: '260px' }}>
        <Waveform
          rawRmsRef={rawRmsRef}
          sensitivityRef={sensitivityRef}
          waveSpeedRef={waveSpeedRef}
          decayRef={decayRef}
        />
      </div>

      {/* Bottom controls */}
      <div style={{ paddingBottom: '2.5rem', display: 'flex', flexDirection: 'column',
        alignItems: 'center', gap: '1.1rem', width: '60%', maxWidth: '640px', minWidth: '260px' }}>

        {/* Sliders row */}
        <div style={{ display: 'flex', gap: '1.5rem', width: '100%' }}>
          <KittSlider label="SENSITIVITY" value={sensitivity} onChange={handleSensitivity} />
          <KittSlider label="SPEED"       value={speed}       onChange={handleSpeed} />
          <KittSlider label="DECAY"       value={decay}       onChange={handleDecay} />
        </div>

        {/* Sound selector + play/stop */}
        <SoundSelector
          sounds={SOUNDS}
          selectedId={selectedId}
          onSelect={setSelectedId}
          onPlay={handlePlay}
          onStop={stopSound}
          isPlaying={isPlaying}
          avail={avail}
        />

        {/* Audio debug status */}
        <div style={{ fontSize: '0.5rem', letterSpacing: '0.15em', color:
          loadStatus === 'error'   ? 'rgba(255,80,80,0.9)'  :
          loadStatus === 'playing' ? 'rgba(255,42,42,0.7)'  :
                                     'rgba(255,42,42,0.3)',
          minHeight: '0.8rem',
        }}>
          {loadStatus === 'error'
            ? `ERROR: ${loadError}`
            : loadStatus.toUpperCase()}
        </div>

        {/* Status label */}
        <div style={{ fontSize: '1.1rem', letterSpacing: '0.4em',
          color: '#ff2a2a', textShadow: '0 0 10px rgba(255,42,42,0.7)' }}>
          {STATUS_LABEL[playStatus]}
        </div>

        {/* Mic status */}
        <div
          onClick={micState === 'prompt' || micState === 'denied' ? enableMic : undefined}
          style={{
            fontSize: '0.55rem', letterSpacing: '0.2em',
            color: micState === 'active'  ? 'rgba(255,42,42,0.45)'
                 : micState === 'denied'  ? 'rgba(255,42,42,0.2)'
                 : 'rgba(255,42,42,0.5)',
            cursor: micState === 'prompt' || micState === 'denied' ? 'pointer' : 'default',
          }}
        >
          {MIC_HINT[micState]}
        </div>
      </div>
    </div>
  )
}
