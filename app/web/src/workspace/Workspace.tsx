import { useEffect, useRef } from 'react'
import HistoryMenu from '../home/HistoryMenu'
import StudioTabs from '../StudioTabs'
import type { Health } from '../api'
import Assets from './AssetLibrary'
import Projects from '../pages/Projects'
import ProjectStudio from '../pages/ProjectStudio'
import MusicPage from '../pages/Music'
import StatusPopover from './StatusPopover'
import './workspace.css'

export default function Workspace({ path, health, offline, refresh }: { path: string; health?: Health; offline: boolean; refresh: () => void }) {
  const main = useRef<HTMLElement>(null)
  const [route, query = ''] = path.split('?')
  const active = route.startsWith('/p/') ? '/projects' : route
  useEffect(() => { main.current?.focus({ preventScroll: true }); window.scrollTo(0, 0) }, [route])
  let page
  if (route.startsWith('/p/')) page = <ProjectStudio key={route} id={route.slice(3)} query={query} onCreditsChanged={refresh} />
  else if (route === '/assets') page = <Assets />
  else if (route === '/music') page = <MusicPage />
  else page = <Projects />
  return <div className="inner-workspace">
    <a href="#main-content" className="skip-link" onClick={e => { e.preventDefault(); main.current?.focus() }}>跳到主要内容</a>
    <header className="work-header">
      <HistoryMenu />
      <StatusPopover health={health} offline={offline} />
    </header>
    <main ref={main} id="main-content" tabIndex={-1} className="work-content">{page}</main>
    <StudioTabs active={active} />
  </div>
}
