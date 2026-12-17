import type { ReactNode } from 'react'
import Sheet from '../shared/Sheet'
import './project-studio.css'

export default function ProjectModal({title,children,onClose,busy=false}: {title:string;children:ReactNode;onClose:()=>void;busy?:boolean}) {
  return <Sheet title={title} onClose={onClose} busy={busy} closeLabel="取消" className="project-modal">
    {children}
  </Sheet>
}
