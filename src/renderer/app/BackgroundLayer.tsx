/**
 * 背景层：图片 / 视频，透明度随主题。关键优化：窗口隐藏时暂停视频解码，
 * 避免 60fps 满分辨率后台烧 CPU/GPU。
 */
import { useRef, useEffect } from 'react'
import { useTheme } from '../hooks/useTheme'

interface Props {
  bgImage: string
  opacity: number
  /** 液态玻璃（v18.5.2）：无壁纸时用可见光场替代纯净实底，玻璃才有可折射的底材 */
  liquidGlass?: boolean
}

/** 液态玻璃光场：无壁纸时铺一层肉眼可见的柔和彩光（参考 winisland 展示页的场），
 *  玻璃控件半透后才能折射出层次——纯净实底上做玻璃=白卡，这是关键。 */
const LIQUID_FIELD_LIGHT =
  'radial-gradient(ellipse 50% 44% at 14% 10%, rgba(96,164,238,.42), transparent 68%),' +
  'radial-gradient(ellipse 44% 40% at 88% 16%, rgba(150,124,224,.34), transparent 66%),' +
  'radial-gradient(ellipse 54% 50% at 52% 96%, rgba(90,200,164,.30), transparent 70%),' +
  'linear-gradient(160deg,#eef2f8,#e4eaf3)'
const LIQUID_FIELD_DARK =
  'radial-gradient(ellipse 50% 44% at 14% 10%, rgba(58,124,224,.34), transparent 68%),' +
  'radial-gradient(ellipse 44% 40% at 88% 16%, rgba(122,84,206,.30), transparent 66%),' +
  'radial-gradient(ellipse 54% 50% at 52% 96%, rgba(36,158,126,.24), transparent 70%),' +
  'linear-gradient(160deg,#20232c,#14161c)'

export default function BackgroundLayer({ bgImage, opacity: bgOpacity, liquidGlass }: Props) {
  const { theme } = useTheme()
  const videoRef = useRef<HTMLVideoElement | null>(null)

  const isVideo = /\.(mp4|mov|webm)$/i.test(bgImage)
  const reduceMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  const ext = bgImage.split('.').pop()?.toLowerCase() || 'mp4'
  const mimeType = ext === 'mov' ? 'video/quicktime' : `video/${ext}`

  // 窗口隐藏/不可见时暂停视频；迅驰引擎的活动期（滚动/流式/工具）也暂停视频解码——
  // 全屏视频解码 + filter 合成是持续开销，与「智能模糊」同一策略：动的时候让路、静止恢复。
  useEffect(() => {
    if (!isVideo) return
    const turbo = document.documentElement.getAttribute('data-turbo') === '1'
    const sync = () => {
      const v = videoRef.current
      if (!v) return
      const active = turbo && document.documentElement.getAttribute('data-turbo-active') === '1'
      if (document.hidden || active) v.pause()
      else v.play().catch(() => {})
    }
    document.addEventListener('visibilitychange', sync)
    window.addEventListener('turbo-changed', sync)
    // turbo-active attribute 由 turbo.ts 挂摘，用 MutationObserver 监听（无 rAF 轮询开销）
    const mo = new MutationObserver(sync)
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-turbo-active'] })
    return () => { document.removeEventListener('visibilitychange', sync); window.removeEventListener('turbo-changed', sync); mo.disconnect() }
  }, [isVideo])

  if (!bgImage) {
    // 关闭壁纸 → 高级渐变背景（随主题，双层径向光晕 + 细网格；纯静态无动画，GPU 友好）
    const party = theme === 'party'
    // v15.6.0：默认纯净实底。Codex 的核心是「纸面留白 + 一条细分隔线」，
    // 满屏径向光晕/网格/视频会让文字发虚、界面发脏。党政红保留极淡暖纸色。
    if (party) return (
      <div style={{ position: 'fixed', inset: 0, pointerEvents: 'none', zIndex: 0, background: '#faf7f0' }} aria-hidden />
    )
    return (
      // v18.5.2：液态玻璃开启时铺可见光场（玻璃折射的底材），否则维持纯净实底 --jt-paper
      <div style={{
        position: 'fixed', inset: 0, pointerEvents: 'none', zIndex: 0,
        background: liquidGlass ? (theme === 'dark' ? LIQUID_FIELD_DARK : LIQUID_FIELD_LIGHT) : 'var(--jt-paper)',
      }} aria-hidden />
    )
  }

  return (
    <div style={{ position: 'fixed', inset: 0, pointerEvents: 'none', zIndex: 0 }} aria-hidden>
      {isVideo && !reduceMotion ? (
        <video ref={videoRef} autoPlay={!reduceMotion} loop={!reduceMotion} muted playsInline preload="auto"
          onCanPlay={(e) => { const v = e.currentTarget; v.play().catch(() => {}) }}
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', opacity: bgOpacity, filter: 'brightness(1.1)' }}>
          <source src={bgImage} type={mimeType} />
        </video>
      ) : (
        <div style={{ position: 'absolute', inset: 0, backgroundImage: `url('${bgImage}')`, backgroundSize: 'cover', backgroundPosition: 'center', opacity: bgOpacity, filter: 'brightness(1.1)' }} />
      )}
    </div>
  )
}
