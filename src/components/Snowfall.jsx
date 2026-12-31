import { useEffect, useRef } from 'react'

// Keep the same depth, drift and six-arm silhouette as the Android canvas.
function makeCrystal() {
  const path = new Path2D()
  for (let i = 0; i < 6; i++) {
    const a = i * Math.PI / 3, x = Math.cos(a), y = Math.sin(a)
    path.moveTo(0, 0)
    path.lineTo(x, y)
    for (const d of [-.2, .2]) {
      path.moveTo(x * .5, y * .5)
      path.lineTo(x * .73 - y * d, y * .73 + x * d)
    }
  }
  return path
}

export default function Snowfall() {
  const ref = useRef(null)
  useEffect(() => {
    const canvas = ref.current
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const crystal = makeCrystal()
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    const flakes = Array.from({ length: 160 }, () => ({
      x: Math.random(), y: Math.random(), phase: Math.random() * Math.PI * 2, depth: Math.random(),
    }))
    let frame, last = 0, t = 0, visible = false
    let width = 0, height = 0, scale = 1
    function draw(now) {
      frame = requestAnimationFrame(draw)
      if (now - last < 32) return
      t += Math.min(now - last, 100) / 1000
      last = now
      const light = document.documentElement.dataset.theme === 'light'
      ctx.setTransform(scale, 0, 0, scale, 0, 0)
      ctx.clearRect(0, 0, width, height)
      ctx.fillStyle = ctx.strokeStyle = light ? '#679AA9' : '#F2FFFD'
      ctx.lineWidth = .13
      ctx.lineCap = 'round'
      const count = Math.min(flakes.length, Math.max(24, Math.floor(width * height / 4200)))
      for (let i = 0; i < count; i++) {
        const f = flakes[i], star = i % 11 === 0, z = star ? .85 : f.depth
        const y = (f.y * (height + 20) + t * (16 + z * 39)) % (height + 20) - 10
        const x = width * f.x + Math.sin(t * (.48 + z * .33) + f.phase) * (8 + z * 14)
        const edge = Math.max(0, Math.min(1, (y + 6) / 35, (height - y) / 65))
        const alpha = (.24 + z * .57) * edge * (light ? .62 : 1)
        ctx.globalAlpha = alpha
        if (star) {
          const r = 5 + f.depth * 3
          ctx.save()
          ctx.translate(x, y)
          ctx.rotate(t * .33 + f.phase)
          ctx.scale(r, r)
          ctx.stroke(crystal)
          ctx.restore()
        } else {
          const r = .65 + z * 1.38
          ctx.beginPath()
          ctx.arc(x, y, r, 0, Math.PI * 2)
          ctx.fill()
          if (z > .72) {
            ctx.globalAlpha = alpha * .12
            ctx.beginPath()
            ctx.arc(x, y, r * 2.2, 0, Math.PI * 2)
            ctx.fill()
          }
        }
      }
    }
    function sync() {
      cancelAnimationFrame(frame)
      ctx.clearRect(0, 0, width, height)
      if (!visible || motion.matches || document.documentElement.dataset.motion === 'reduce' ||
          document.hidden || document.documentElement.hasAttribute('data-paused') || !width || !height) return
      last = performance.now() - 34
      frame = requestAnimationFrame(draw)
    }
    const size = new ResizeObserver(([entry]) => {
      width = entry.contentRect.width
      height = entry.contentRect.height
      scale = Math.min(2, window.devicePixelRatio || 1)
      canvas.width = Math.round(width * scale)
      canvas.height = Math.round(height * scale)
      sync()
    })
    const view = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; sync() })
    const preference = new MutationObserver(sync)
    preference.observe(document.documentElement, { attributes: true, attributeFilter: ['data-motion', 'data-paused'] })
    size.observe(canvas)
    view.observe(canvas)
    document.addEventListener('visibilitychange', sync)
    motion.addEventListener('change', sync)
    return () => {
      cancelAnimationFrame(frame)
      size.disconnect()
      view.disconnect()
      preference.disconnect()
      document.removeEventListener('visibilitychange', sync)
      motion.removeEventListener('change', sync)
    }
  }, [])
  return <canvas ref={ref} className="snowfall" aria-hidden="true" />
}
