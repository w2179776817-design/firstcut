const outlinePaths = {
  arrow: 'M6 18 18 6M8 6h10v10',
  arrowUp: 'M12 19V5M6 11l6-6 6 6',
  arrowLeft: 'M19 12H5M11 18l-6-6 6-6',
  arrowUpRight: 'M7 17 17 7M9 7h8v8',
  external: 'M14 4h6v6M20 4l-9 9M10 6H6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4',
  chevronLeft: 'm15 18-6-6 6-6',
  chevronRight: 'm9 18 6-6-6-6',
  chevronDown: 'm6 9 6 6 6-6',
  plus: 'M12 5v14M5 12h14',
  check: 'm5 12.5 4.5 4.5L19 7.5',
  checkCircle: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm-3.5-9 2.4 2.4 4.8-4.8',
  dots: 'M6 12h.01M12 12h.01M18 12h.01',
  pause: 'M8 5v14M16 5v14',
  play: 'm7 4 12 8-12 8Z',
  download: 'M12 4v11m0 0-4-4m4 4 4-4M5 19h14',
  upload: 'M12 15V4m0 0-4 4m4-4 4 4M4 17v1.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V17',
  paperclip: 'm15.5 7.5-6.8 6.8a2 2 0 1 0 2.8 2.8l7.2-7.2a4 4 0 0 0-5.6-5.6l-7.2 7.2a6 6 0 1 0 8.5 8.5l6.1-6.1',
  trash: 'M4 7h16M9.5 7V5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v2M6.5 7l.8 12a1.5 1.5 0 0 0 1.5 1.4h6.4a1.5 1.5 0 0 0 1.5-1.4l.8-12M10 11v5M14 11v5',
  edit: 'M15.5 5.5 18.5 8.5M5 19l3.8-.8L19 8a1.5 1.5 0 0 0 0-2.1l-.9-.9a1.5 1.5 0 0 0-2.1 0L5.8 15.2 5 19Z',
  sun: 'M12 7a5 5 0 1 1 0 10 5 5 0 0 1 0-10M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  sliders: 'M5 4v6m0 4v6m7-16v10m0 4v2m7-16v2m0 4v10M2 10h6m1 6h6m1-10h6',
  home: 'M4 10.5 12 4l8 6.5V19a1.5 1.5 0 0 1-1.5 1.5h-4v-5.5h-5v5.5h-4A1.5 1.5 0 0 1 4 19Z',
  projects: 'm12 3.5 8.5 4.75L12 13 3.5 8.25ZM3.5 12.25 12 17l8.5-4.75M3.5 16.25 12 21l8.5-4.75',
  assets: 'M4.5 6A1.5 1.5 0 0 1 6 4.5h12A1.5 1.5 0 0 1 19.5 6v12a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 18Zm0 9.5 4.2-4.2a1.2 1.2 0 0 1 1.7 0l3.1 3.1 2.1-2.1a1.2 1.2 0 0 1 1.7 0l2.2 2.2M9 9a1.25 1.25 0 1 1 0 .01',
  aperture: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm2.3-12 3.7 6.4M9.7 9l3.7-6.4M7.4 13l-3.7-6.4M9.7 15l-3.7 6.4M14.3 15l-3.7 6.4M16.6 11l3.7 6.4',
  video: 'M4 7.5A1.5 1.5 0 0 1 5.5 6h9A1.5 1.5 0 0 1 16 7.5v9a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 4 16.5Zm12 3 4-2.5v8l-4-2.5',
  music: 'M9 17.5V6.2l10-2.2v11.5M9 17.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Zm10-2a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z',
  vinyl: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-6.2a2.8 2.8 0 1 0 0-5.6 2.8 2.8 0 0 0 0 5.6ZM7.2 8.5a6 6 0 0 1 4.8-2.3',
  waves: 'M3 9c2.2-2 4.5-2 6.7 0 2.2 2 4.4 2 6.6 0 1.6-1.4 3.1-1.8 4.7-1M3 15c2.2-2 4.5-2 6.7 0 2.2 2 4.4 2 6.6 0 1.6-1.4 3.1-1.8 4.7-1',
  close: 'M6 6l12 12M18 6 6 18',
  search: 'M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14Zm5.2-1.8L20 20',
  film: 'M4.5 6.5A1.5 1.5 0 0 1 6 5h12a1.5 1.5 0 0 1 1.5 1.5v11A1.5 1.5 0 0 1 18 19H6a1.5 1.5 0 0 1-1.5-1.5Zm0 3.5h15M8.5 5l2 5M14 5l2 5',
  text: 'M5 6h14M12 6v13M8.5 19h7',
  list: 'M9 7h11M9 12h11M9 17h11M4.5 7h.01M4.5 12h.01M4.5 17h.01',
}

const filledPaths: Partial<Record<keyof typeof outlinePaths, string>> = {
  home: 'M11.1 3.4a1.4 1.4 0 0 1 1.8 0l7.5 6.2c.4.3.6.8.6 1.3V19a2 2 0 0 1-2 2h-4.5v-5.5h-5V21H5a2 2 0 0 1-2-2v-8.1c0-.5.2-1 .6-1.3Z',
  projects: 'M12 2.8 21 7.8l-9 5-9-5 9-5Zm-7.3 8.6L12 15.5l7.3-4.1 1.7.95-9 5-9-5 1.7-.95Zm0 4L12 19.5l7.3-4.1 1.7.95-9 5-9-5 1.7-.95Z',
  assets: 'M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm3 3.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Zm9 8.7-2.2-2.2a1 1 0 0 0-1.4 0l-2 2-3-3a1 1 0 0 0-1.4 0L6 15v3h12v-1.8Z',
  music: 'M19.8 3.2A1 1 0 0 0 18.7 3l-10 2.2a1 1 0 0 0-.7 1v9.1a3.5 3.5 0 1 0 2 3.2V8.8l8-1.8v6.3a3.5 3.5 0 1 0 2 3.2V4a1 1 0 0 0-.2-.8Z',
  play: 'M7.5 4.3a1.2 1.2 0 0 1 1.8-.1l10.2 6.8a1.2 1.2 0 0 1 0 2L9.3 19.8a1.2 1.2 0 0 1-1.8-1V5.2c0-.4.1-.7.3-.9Z',
}

export type IconName = keyof typeof outlinePaths

export function Icon({ name, filled = false, size = 20 }: { name: IconName; filled?: boolean; size?: number }) {
  const fillPath = filled ? filledPaths[name] : undefined
  if (fillPath) {
    return (
      <svg className="line-icon" width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d={fillPath} />
      </svg>
    )
  }
  return (
    <svg className="line-icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={name === 'dots' ? '2.8' : '1.9'} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={outlinePaths[name]} />
    </svg>
  )
}
