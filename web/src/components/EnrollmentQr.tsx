import { useEffect, useRef, useState } from 'react'
import { Button } from './ui/button'

export function EnrollmentQr({ value }: { value: string }) {
  const [src, setSrc] = useState('')
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    void import('qrcode').then(({ default: qr }) => qr.toDataURL(value, { width: 320, margin: 3 }))
      .then((url) => { if (active) setSrc(url) }).catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [value])
  if (failed) return <p role="status">二维码暂时无法生成，可复制下方手动码。</p>
  return src && <img alt="用于设备授权的二维码" src={src} className="mx-auto w-52 max-w-full" />
}

export function ScanCode({ onCode }: { onCode: (value: string) => void }) {
  const [scanning, setScanning] = useState(false)
  const [issue, setIssue] = useState('')
  const video = useRef<HTMLVideoElement>(null)

  useEffect(() => {
    if (!scanning) return
    let closed = false
    let stream: MediaStream | undefined
    let timer = 0
    const player = video.current!
    async function start() {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false })
      if (closed) { stream.getTracks().forEach((track) => track.stop()); return }
      player.srcObject = stream
      await player.play()
      const { default: decode } = await import('jsqr')
      const canvas = document.createElement('canvas')
      const context = canvas.getContext('2d', { willReadFrequently: true })
      if (!context) throw new Error('canvas')
      function frame() {
        if (closed || !context) return
        if (player.readyState >= 2 && player.videoWidth > 0) {
          const scale = Math.min(1, 720 / Math.max(player.videoWidth, player.videoHeight))
          canvas.width = Math.round(player.videoWidth * scale)
          canvas.height = Math.round(player.videoHeight * scale)
          context.drawImage(player, 0, 0, canvas.width, canvas.height)
          const pixels = context.getImageData(0, 0, canvas.width, canvas.height)
          const result = decode(pixels.data, pixels.width, pixels.height, { inversionAttempts: 'dontInvert' })
          if (result) { onCode(result.data); setScanning(false); return }
        }
        timer = window.setTimeout(frame, 160)
      }
      frame()
    }
    void start().catch(() => {
      if (!closed) { setIssue('摄像头无法使用。请允许相机访问，或粘贴下方的手动码。'); setScanning(false) }
    })
    return () => { closed = true; clearTimeout(timer); stream?.getTracks().forEach((track) => track.stop()); player.srcObject = null }
  }, [onCode, scanning])
  return <div className="grid justify-items-start gap-2">
    <Button size="sm" variant="secondary" onClick={() => { setIssue(''); setScanning(!scanning) }}>{scanning ? '关闭摄像头' : '扫码填入'}</Button>
    {scanning && <video ref={video} autoPlay muted playsInline className="w-full max-w-xs rounded-lg" aria-label="扫描另一台设备显示的二维码" />}
    {issue && <p role="status">{issue}</p>}
  </div>
}
