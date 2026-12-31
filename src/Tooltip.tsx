import { useEffect, useId } from 'react'
import './tooltip.css'

// One delegated tooltip also covers dynamic Issue rows and portals in native dialogs.
export function Tooltip() {
  const id = useId()
  useEffect(() => {
    const tip = document.createElement('div')
    tip.className = 'lens-tip'
    tip.setAttribute('role', 'tooltip')
    tip.id = id
    let timer = 0
    let anchor: HTMLElement | null = null
    function hide() {
      clearTimeout(timer)
      if (anchor?.getAttribute('aria-describedby') === id) anchor.removeAttribute('aria-describedby')
      tip.remove()
      anchor = null
    }
    function show(target: HTMLElement) {
      if (!target.isConnected || !target.dataset.tip || !target.getClientRects().length) return hide()
      tip.textContent = target.dataset.tip
      const layer = target.closest('dialog') ?? document.body
      layer.append(tip)
      const rect = target.getBoundingClientRect()
      const width = tip.offsetWidth
      const height = tip.offsetHeight
      const center = rect.left + rect.width / 2
      const left = Math.max(8, Math.min(center - width / 2, innerWidth - width - 8))
      const above = rect.top >= height + 14
      const top = above ? rect.top - height - 9 : rect.bottom + 9
      tip.dataset.side = above ? 'above' : 'below'
      tip.style.left = left + 'px'
      tip.style.top = Math.max(6, Math.min(top, innerHeight - height - 6)) + 'px'
      tip.style.setProperty('--arrow', Math.max(10, Math.min(width - 10, center - left)) + 'px')
      if (!target.hasAttribute('aria-describedby') && target.getAttribute('aria-label') !== target.dataset.tip)
        target.setAttribute('aria-describedby', id)
    }
    function find(target: EventTarget | null) {
      return target instanceof Element ? target.closest<HTMLElement>('[data-tip]') : null
    }
    function enter(event: PointerEvent | FocusEvent) {
      const target = find(event.target)
      if (!target || target === anchor) return
      if ('pointerType' in event ? event.pointerType === 'touch' : !target.matches(':focus-visible')) return
      hide()
      anchor = target
      timer = window.setTimeout(() => show(target), target.closest('.heat-cells') ? 60 : 300)
    }
    function leave(event: PointerEvent | FocusEvent) {
      if (anchor && anchor === find(event.target) && anchor !== find(event.relatedTarget)) hide()
    }
    function dismiss(event: KeyboardEvent) {
      if (event.key === 'Escape') hide()
    }
    const events = new AbortController()
    const options = { signal: events.signal, capture: true }
    document.addEventListener('pointerover', enter, options)
    document.addEventListener('pointerout', leave, options)
    document.addEventListener('focusin', enter, options)
    document.addEventListener('focusout', leave, options)
    document.addEventListener('pointerdown', hide, options)
    document.addEventListener('keydown', dismiss, options)
    document.addEventListener('close', hide, options)
    window.addEventListener('scroll', hide, options)
    window.addEventListener('resize', hide, options)
    window.addEventListener('blur', hide, options)
    return () => { events.abort(); hide() }
  }, [id])
  return null
}
