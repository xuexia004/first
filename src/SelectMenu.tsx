import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown } from 'lucide-react'
import './select-menu.css'

type SelectProps = {
  label: string
  value: string
  options: [string, string][]
  onChange: (value: string) => void
  icon?: ReactNode
  disabled?: boolean
  variant?: 'compact' | 'field' | 'inline'
}

// Native customizable pickers retain the platform's typeahead, focus and form behavior.
const nativePicker =
  CSS.supports('appearance: base-select') &&
  CSS.supports('selector(::picker(select))') &&
  CSS.supports('selector(:open)')

export function Select(props: SelectProps) {
  const { value, options, label, onChange, icon, disabled, variant = 'compact' } = props
  const current = options.find(([key]) => key === value)?.[1] ?? options[0]?.[1]
  return (
    <span className={'picker picker-' + variant + (variant === 'compact' ? ' select' : '')}>
      {icon}
      <span className="picker-value" aria-hidden="true">
        {current}
      </span>
      <ChevronDown className="picker-arrow" size={15} />
      {nativePicker ? (
        <select
          className="picker-input"
          title={current}
          aria-label={label}
          disabled={disabled}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && event.currentTarget.matches(':open')) event.stopPropagation()
          }}
        >
          {options.map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      ) : (
        <Listbox {...props} />
      )}
    </span>
  )
}

// Engines without ::picker(select) use the same visual language and a select-only combobox.
function Listbox({ label, value, options, onChange, disabled }: SelectProps) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const search = useRef({ value: '', time: 0 })
  const [active, setActive] = useState(-1)
  const selected = Math.max(
    0,
    options.findIndex(([key]) => key === value),
  )
  const open = !disabled && active >= 0 && active < options.length

  useLayoutEffect(() => {
    if (!open) {
      search.current.time = -Infinity
      return
    }
    const button = trigger.current!
    const list = menu.current!
    function align() {
      const r = button.getBoundingClientRect()
      if (r.bottom <= 0 || r.top >= window.innerHeight) {
        setActive(-1)
        return
      }
      const below = window.innerHeight - r.bottom
      const above = below < Math.min(list.scrollHeight, 300) + 16 && r.top > below
      list.style.minWidth = Math.max(164, r.width) + 'px'
      list.style.maxHeight = Math.min(300, Math.max(40, (above ? r.top : below) - 16)) + 'px'
      list.style.left = Math.max(8, Math.min(r.left, window.innerWidth - list.offsetWidth - 8)) + 'px'
      list.style.top = (above ? r.top - list.offsetHeight - 6 : r.bottom + 6) + 'px'
    }
    function outside(event: PointerEvent) {
      if (!list.contains(event.target as Node) && !button.contains(event.target as Node)) setActive(-1)
    }
    align()
    document.addEventListener('pointerdown', outside, true)
    window.addEventListener('resize', align)
    window.addEventListener('scroll', align, true)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('resize', align)
      window.removeEventListener('scroll', align, true)
    }
  }, [open])

  useLayoutEffect(() => {
    menu.current?.children[active]?.scrollIntoView({ block: 'nearest' })
  }, [active])

  function choose(index: number) {
    setActive(-1)
    if (value !== options[index][0]) onChange(options[index][0])
  }

  function keydown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.ctrlKey || event.metaKey || !options.length) return
    const last = options.length - 1
    switch (event.key) {
      case 'Tab':
        setActive(-1)
        return
      case 'Escape':
        if (!open) return
        event.stopPropagation()
        setActive(-1)
        break
      case ' ':
      case 'Enter':
        if (open) choose(active)
        else setActive(selected)
        break
      case 'ArrowDown':
        setActive(open ? Math.min(last, active + 1) : selected)
        break
      case 'ArrowUp':
        setActive(open ? Math.max(0, active - 1) : selected)
        break
      case 'Home':
        setActive(0)
        break
      case 'End':
        setActive(last)
        break
      default: {
        if (event.key.length !== 1) return
        const now = performance.now()
        const prefix = (now - search.current.time < 650 ? search.current.value : '') + event.key.toLowerCase()
        search.current = { value: prefix, time: now }
        const index = options.findIndex(([, name]) => name.toLowerCase().startsWith(prefix))
        if (index >= 0) setActive(index)
      }
    }
    event.preventDefault()
  }

  return (
    <>
      <button
        type="button"
        ref={trigger}
        role="combobox"
        className="picker-input"
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? id : undefined}
        aria-activedescendant={open ? id + '-' + active : undefined}
        disabled={disabled}
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true })
          setActive(open ? -1 : selected)
        }}
        onKeyDown={keydown}
        onBlur={() => setActive(-1)}
      >
        {options[selected]?.[1]}
      </button>
      {open &&
        createPortal(
          <div id={id} className="picker-panel" ref={menu} role="listbox" aria-label={label}>
            {options.map(([key, name], index) => (
              <div
                key={key}
                id={id + '-' + index}
                role="option"
                aria-selected={key === value}
                data-active={index === active}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => choose(index)}
              >
                {name}
                {key === value && <Check size={15} />}
              </div>
            ))}
          </div>,
          trigger.current?.closest('dialog') ?? document.body,
        )}
    </>
  )
}
