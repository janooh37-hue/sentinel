import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { UniformArt } from './UniformArt'
import { UNIFORM_ART_GROUPS, UNIFORM_ART_KINDS, UNIFORM_ART_LABELS } from './uniformArtCatalog'

describe('UniformArt', () => {
  it('renders distinct drawings for the catalogued garments', () => {
    const { container, rerender } = render(<UniformArt />)
    const drawings = UNIFORM_ART_KINDS.map(kind => {
      rerender(<UniformArt kind={kind} />)
      return container.querySelector('svg')?.innerHTML
    })
    expect(new Set(drawings).size).toBe(UNIFORM_ART_KINDS.length)
  })

  it.each([undefined, null, 'unknown', '__proto__'])('falls back to polo for %s', kind => {
    const { container, rerender } = render(<UniformArt kind="polo" />)
    const polo = container.innerHTML
    rerender(<UniformArt kind={kind} />)
    expect(container.innerHTML).toBe(polo)
  })

  it('is decorative and unfocusable, with a configurable frame', () => {
    const { container, rerender } = render(<UniformArt kind="suit" />)
    expect(container.querySelector('svg')).toHaveAttribute('width', '48')
    expect(container.querySelector('svg')).toHaveAttribute('height', '48')
    rerender(<UniformArt kind="suit" size={96} className="uniform-preview" />)
    const svg = container.querySelector('svg')
    expect(svg).toHaveAttribute('viewBox', '20 20 80 90')
    expect(svg).toHaveAttribute('width', '96')
    expect(svg).toHaveAttribute('height', '96')
    expect(svg).toHaveClass('uniform-preview')
    expect(svg).toHaveAttribute('aria-hidden', 'true')
    expect(svg).toHaveAttribute('focusable', 'false')
    expect(svg).not.toHaveAttribute('tabindex')
    expect(svg?.querySelector('title, text')).toBeNull()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })

  it('provides bilingual labels and valid groups for every drawing', () => {
    expect(UNIFORM_ART_LABELS.map(entry => entry.kind)).toEqual(UNIFORM_ART_KINDS)
    expect(UNIFORM_ART_GROUPS.map(entry => entry.id)).toEqual(['tops', 'outerwear', 'bottoms', 'headwear', 'footwear', 'accessories'])
    for (const entry of [...UNIFORM_ART_GROUPS, ...UNIFORM_ART_LABELS]) {
      expect(entry.en).toMatch(/[A-Za-z]/)
      expect(entry.ar).toMatch(/[\u0600-\u06ff]/)
    }
    for (const entry of UNIFORM_ART_LABELS) {
      expect(UNIFORM_ART_GROUPS.some(group => group.id === entry.group)).toBe(true)
    }
    expect(UNIFORM_ART_LABELS.find(entry => entry.kind === 'polo')).toEqual({ kind: 'polo', en: 'Polo shirt', ar: 'قميص بولو', group: 'tops' })
  })
})
