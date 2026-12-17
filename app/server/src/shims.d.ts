declare module 'ffprobe-static' {
  const ffprobe: { path: string }
  export default ffprobe
}

declare module 'heic-convert' {
  const convert: (o: { buffer: Buffer | ArrayBuffer; format: 'JPEG' | 'PNG'; quality?: number }) => Promise<ArrayBuffer>
  export default convert
}
