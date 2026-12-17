const ordinal = (index:number) => String(index+1).padStart(2,'0')

// Keep titles useful on phones and desktop; ASCII fallback is for older browsers.
export function downloadTitle(title:string) {
  return Array.from(title.replace(/[\uD800-\uDFFF]/gu,'\uFFFD').replace(/[<>:"/\\|?*\p{Cc}\p{Cf}]/gu,' ').replace(/\s+/g,' ').replace(/^[. ]+|[. ]+$/g,''))
    .slice(0,42).join('').trim()||'Firstcut'
}

export function attachmentHeader(name:string,fallback:string) {
  const encoded=encodeURIComponent(name).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase())
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

export function trialDisposition(title:string,versionIndex:number,shotIndex?:number) {
  const label=downloadTitle(title)
  const version='v'+ordinal(versionIndex)
  const shot=shotIndex===undefined?undefined:ordinal(shotIndex)
  const fallback='video-studio-'+version+(shot?'-shot'+shot:'')+'.mp4'
  const name=label+'-'+(shot?'镜头'+shot:'成片')+'-'+version+'.mp4'
  return attachmentHeader(name,fallback)
}
