import { useLayoutEffect, useRef } from 'react'
import { THEME_CHANGE_EVENT } from '../theme'

const inkAlphabet = ' .:+*TEA#@'

// Original silhouettes in a common 240 × 120 drawing space, sampled into character sprites.
const outlines = {
  shark: 'M6 59 Q18 42 63 40 Q82 38 91 36 L108 9 Q113 4 111 31 L111 38 Q148 42 182 52 L194 48 L191 54 Q201 56 208 55 Q216 47 233 18 Q232 36 221 58 Q227 69 234 78 Q222 76 208 64 Q194 64 175 64 L183 75 L165 66 Q134 70 111 72 L91 99 Q86 102 90 73 Q79 75 64 74 L55 83 L56 73 Q34 75 16 67 Q2 63 6 59 Z',
  ray: 'M119 17 Q127 11 134 24 Q151 37 175 37 Q202 33 230 17 Q219 43 194 64 Q171 82 143 79 Q131 82 126 86 L103 117 L119 82 Q102 82 83 74 Q55 71 33 54 Q15 39 6 22 Q36 34 65 36 Q91 37 110 24 L114 15 Z',
  fish: 'M8 60 Q31 35 73 39 Q108 24 127 31 L129 39 Q164 42 193 56 L232 34 L224 59 L235 81 L191 66 Q152 83 107 81 L87 94 L91 78 Q46 83 8 61 Z',
}
type Species = keyof typeof outlines
type Sprite = ReturnType<typeof makeSprite>

function pattern(x: number, y: number) {
  const n = Math.sin(x * 27.31 + y * 73.19) * 4321.873
  return n - Math.floor(n)
}

function makeSprite(species: Species, alphabet: string, width: number, scale: number, inkColor: string, tiny = false) {
  const canvas = document.createElement('canvas')
  const height = width / 2
  canvas.width = Math.round(width * scale)
  canvas.height = Math.round(height * scale)
  const context = canvas.getContext('2d')!
  const contour = new Path2D(outlines[species])
  const cell = tiny ? 2.3 : 5.4
  // Test the contour in its native coordinates before scaling the rendering context.
  const cells: { x: number; y: number; shade: number; opacity: number }[] = []
  for (let y = cell; y < height; y += cell * 1.12) {
    for (let x = cell; x < width; x += cell) {
      const sx = x / width * 240, sy = y / height * 120
      if (!context.isPointInPath(contour, sx, sy)) continue
      const grain = pattern(sx, sy)
      const spine = species === 'ray' ? 47 + Math.abs(sx - 120) * .12 : 55 + Math.sin(sx / 46) * 6
      const ridge = Math.max(0, 1 - Math.abs(sy - spine) / 32)
      const markings = species === 'shark' ? .14 * Math.sin(sx * .18 + sy * .105) : .11 * Math.cos(sx * .28 - sy * .21)
      const shade = Math.max(.08, Math.min(.99, .36 + ridge * .24 + markings + (grain - .5) * .57))
      if (grain > .12 || shade > .58) cells.push({ x, y, shade, opacity: .39 + shade * .6 })
    }
  }
  context.scale(scale, scale)
  context.font = (tiny ? 3.7 : 7.2) + 'px ui-monospace, "PingFang SC", monospace'
  context.textAlign = 'center'
  context.textBaseline = 'middle'
  context.fillStyle = inkColor
  for (const dot of cells) {
    context.globalAlpha = dot.opacity
    context.fillText(alphabet[Math.max(1, Math.floor(dot.shade * alphabet.length))], dot.x, dot.y)
  }
  return { canvas, width, height }
}

type Mode = 'home' | 'browse' | 'focus'
type OceanProps = { playing: boolean; speed?: number; mode?: Mode; className?: string }
const pace: Record<Mode, number> = { home: 1, browse: .54, focus: 0 }

// Four small schools follow independent, bounded courses around the margins.
const schools = [
  { x: .105, y: .49, radius: .085, rise: .047, rate: .275, phase: .35, depth: .82 },
  { x: .49, y: .165, radius: .116, rise: .042, rate: .225, phase: 2.55, depth: .66 },
  { x: .89, y: .44, radius: .092, rise: .055, rate: .295, phase: 4.20, depth: 1 },
  { x: .44, y: .834, radius: .103, rise: .047, rate: .25, phase: 5.45, depth: .87 },
]
const schoolMembers = Array.from({ length: 81 }, (_, i) => {
  const along = pattern(i + 1, 5) - .5
  const across = (pattern(i, 3) - .5) * (1 - .9 * Math.abs(along))
  return {
    school: schools[i % schools.length], along, across,
    depth: .87 + .22 * pattern(i, 8),
    length: .011 + .014 * pattern(i, 7),
    beat: pattern(i, 1) * Math.PI * 2,
  }
})

export default function OceanCanvas({ playing, speed = 0.75, mode = 'home', className = 'sea-canvas' }: OceanProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const options = useRef({ playing, speed, mode })
  const sync = useRef<() => void>(() => {})
  useLayoutEffect(() => {
    options.current = { playing, speed, mode }
    sync.current()
  }, [playing, speed, mode])

  useLayoutEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
    const forced = window.matchMedia('(forced-colors: active)')
    let spriteKey = ''
    let rippleColor = '#6b6394'
    let sprites: { shark: Sprite; ray: Sprite; minnow: Sprite } | undefined
    let width = 0, height = 0, pixels = 0, time = 0, frame = 0, last = 0, nextPaint = 0
    let pointer: { x: number; y: number } | undefined
    let ripple: { x: number; y: number; at: number } | undefined

    const readThemeColors = () => {
      const probe = document.createElement('span')
      probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;color:var(--ocean-ink);border-color:var(--ocean-ripple)'
      document.body.appendChild(probe)
      const cs = getComputedStyle(probe)
      const ink = cs.color || '#3c365a'
      const rip = cs.borderTopColor || '#6b6394'
      probe.remove()
      return { ink, rip }
    }

    const paint = () => {
      if (!sprites || !width || !height) return
      ctx.clearRect(0, 0, width, height)
      const narrow = width < 760
      const span = Math.min(width, height * 1.88)
      const t = time
      const swim = (sprite: Sprite, x: number, y: number, size: number, tilt: number, phase: number, facing: number, alpha: number) => {
        const course = t * .067 + phase
        let cx = width * (x + (Math.sin(course) - Math.sin(phase)) * (narrow ? .056 : .082))
        let cy = height * (y + (Math.cos(course * .79) - Math.cos(phase * .79)) * .038)
        if (pointer) {
          const dx = cx - pointer.x, dy = cy - pointer.y
          const distance = Math.hypot(dx, dy) || 1
          const push = Math.max(0, 1 - distance / (80 + size * .18)) * 10
          cx += dx / distance * push
          cy += dy / distance * push
        }
        const isRay = sprite === sprites?.ray
        const h = size * .5
        const beat = t * (isRay ? 1.2 : 2.05) + phase
        ctx.save()
        ctx.translate(cx, cy)
        ctx.rotate(tilt + .048 * Math.sin(course * 2))
        ctx.scale(facing, 1 + .027 * Math.sin(beat * .5))
        ctx.globalAlpha = alpha
        // The shark's tail bends along its spine; the ray lifts both wingtips together.
        const bands = 20
        for (let i = 0; i < bands; i++) {
          const u = (i + .5) / bands
          const reach = isRay ? Math.abs(2 * u - 1) : u
          const offset = h * reach * reach * Math.sin(beat - 3.3 * reach) * (isRay ? .10 : .081)
          const a = Math.round(i / bands * sprite.canvas.width)
          const b = Math.round((i + 1) / bands * sprite.canvas.width)
          ctx.drawImage(sprite.canvas, a, 0, b - a, sprite.canvas.height, (i / bands - .5) * size, -h / 2 + offset, size / bands + .12, h)
        }
        ctx.restore()
      }

      swim(sprites.shark, narrow ? .18 : .16, narrow ? .23 : .25, span * (narrow ? .78 : .45), -.40, .45, 1, .88)
      swim(sprites.ray, .84, narrow ? .16 : .18, span * (narrow ? .57 : .33), .39, 1.55, 1, .80)
      swim(sprites.shark, narrow ? .86 : .82, .78, span * (narrow ? .78 : .48), -.28, 2.7, -1, .92)
      swim(sprites.ray, .15, .87, span * (narrow ? .40 : .21), -.53, 4.8, 1, .70)

      // Followers round each bend a fraction later than the fish at the front.
      const count = narrow ? 57 : schoolMembers.length
      const minnow = sprites.minnow.canvas
      for (let i = 0; i < count; i++) {
        const fish = schoolMembers[i]
        const school = fish.school
        const turn = t * school.rate + school.phase + fish.along * .92
        const heading = Math.cos(turn)
        const depth = school.depth * fish.depth * (1 + .10 * Math.sin(turn))
        const spread = .095 + .026 * Math.sin(turn * 2)
        const x = school.x + school.radius * Math.sin(turn) + fish.along * .135
        const y = school.y + school.rise * Math.cos(turn) + fish.across * spread + .004 * Math.sin(t * 1.15 + fish.beat)
        const length = Math.max(7, span * fish.length * depth)
        let cx = x * width, cy = y * height
        if (pointer) {
          const dx = cx - pointer.x, dy = cy - pointer.y
          const distance = Math.hypot(dx, dy) || 1
          const push = Math.max(0, 1 - distance / 96) * 11 * depth
          cx += dx / distance * push
          cy += dy / distance * push
        }
        ctx.save()
        ctx.translate(cx, cy)
        // A school turns in depth. Its silhouettes narrow before their headings reverse.
        const bodyWidth = -Math.tanh(3.3 * heading)
        const pitch = .32 * Math.sin(turn) + .057 * Math.sin(t * 2.9 + fish.beat)
        ctx.transform(bodyWidth, pitch, 0, 1, 0, 0)
        ctx.globalAlpha = .44 + .34 * depth
        ctx.drawImage(minnow, -length / 2, -length / 4, length, length / 2)
        ctx.restore()
      }
      if (ripple) {
        const age = performance.now() - ripple.at
        if (age > 1600) ripple = undefined
        else {
          ctx.save()
          ctx.strokeStyle = rippleColor
          ctx.globalAlpha = .34 * (1 - age / 1600)
          ctx.setLineDash([1.5, 4.5])
          for (const offset of [0, 9]) {
            const r = 5 + age * .047 + offset
            ctx.beginPath()
            ctx.ellipse(ripple.x, ripple.y, r, r * .40, -.09, 0, Math.PI * 2)
            ctx.stroke()
          }
          ctx.restore()
        }
      }
    }

    const resize = () => {
      const w = canvas.clientWidth, h = canvas.clientHeight
      const dpr = Math.min(window.devicePixelRatio || 1, w < 760 ? 1.5 : 2)
      const size = w < 760 ? 330 : 570
      const { ink, rip } = readThemeColors()
      rippleColor = rip
      const key = [size, dpr, ink].join('/')
      if (w === width && h === height && pixels === dpr && spriteKey === key) return
      if (w !== width || h !== height || pixels !== dpr) {
        width = w; height = h; pixels = dpr
        canvas.width = Math.round(width * dpr)
        canvas.height = Math.round(height * dpr)
      }
      if (spriteKey !== key) {
        sprites = {
          shark: makeSprite('shark', inkAlphabet, size, dpr, ink),
          ray: makeSprite('ray', inkAlphabet, size, dpr, ink),
          minnow: makeSprite('fish', inkAlphabet, 42, dpr, ink, true),
        }
        spriteKey = key
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      paint()
    }
    const tick = (now: number) => {
      const state = options.current
      const frameTime = state.mode === 'home' ? 1000 / 27 : 1000 / 20
      if (!last || now >= nextPaint - .25) {
        if (last) time += Math.min(90, now - last) * .001 * Math.max(0, state.speed) * pace[state.mode]
        // The deadline maintains cadence while elapsed time uses the actual previous paint.
        nextPaint = nextPaint ? Math.max(now, nextPaint + frameTime) : now + frameTime
        last = now
        paint()
      }
      frame = requestAnimationFrame(tick)
    }
    const update = () => {
      cancelAnimationFrame(frame)
      last = 0
      nextPaint = 0
      const state = options.current
      if (state.mode !== 'home' || !state.playing || reduced.matches || document.hidden) { pointer = undefined; ripple = undefined }
      if (!document.hidden && !forced.matches) {
        resize()
        paint()
        if (state.playing && !reduced.matches && pace[state.mode] && state.speed > 0) frame = requestAnimationFrame(tick)
      }
    }
    const acceptsPointer = (event: PointerEvent) => {
      const state = options.current
      return state.mode === 'home' && state.playing && !reduced.matches && !forced.matches &&
        !(event.target instanceof Element && event.target.closest('a,button,input,textarea,select,summary,dialog,[role="dialog"],[popover]'))
    }
    const move = (event: PointerEvent) => {
      pointer = event.pointerType === 'mouse' && acceptsPointer(event) ? { x: event.clientX, y: event.clientY } : undefined
    }
    const press = (event: PointerEvent) => {
      if (acceptsPointer(event)) ripple = { x: event.clientX, y: event.clientY, at: performance.now() }
    }
    const leave = () => { pointer = undefined }
    const observer = new ResizeObserver(resize)
    observer.observe(canvas)
    window.addEventListener('pointermove', move, { passive: true })
    window.addEventListener('pointerdown', press, { passive: true })
    window.addEventListener(THEME_CHANGE_EVENT, resize)
    document.documentElement.addEventListener('pointerleave', leave)
    document.addEventListener('visibilitychange', update)
    reduced.addEventListener('change', update)
    forced.addEventListener('change', update)
    sync.current = update
    update()
    return () => {
      sync.current = () => {}
      cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerdown', press)
      window.removeEventListener(THEME_CHANGE_EVENT, resize)
      document.documentElement.removeEventListener('pointerleave', leave)
      document.removeEventListener('visibilitychange', update)
      reduced.removeEventListener('change', update)
      forced.removeEventListener('change', update)
    }
  }, [])
  return <canvas ref={canvasRef} className={className} aria-hidden="true" />
}
