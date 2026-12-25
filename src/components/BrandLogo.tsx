interface Props {
  size?: 'header' | 'auth'
  className?: string
}

/** Shared SVG artwork keeps the logo independent of the reading-font setting. */
export default function BrandLogo({ size = 'header', className = '' }: Props) {
  const isAuth = size === 'auth'

  return (
    <span
      role="img"
      aria-label="TransMeet"
      className={`inline-flex min-w-0 items-center ${isAuth ? 'gap-3' : 'gap-2'} ${className}`}
    >
      <svg
        viewBox="0 0 64 64"
        aria-hidden="true"
        focusable="false"
        className={`shrink-0 ${isAuth ? 'h-12 w-12' : 'h-8 w-8'}`}
      >
        <use
          href="/brand/transmeet.svg#transmeet-left"
          className="fill-[rgb(var(--brand-secondary))]"
        />
        <use
          href="/brand/transmeet.svg#transmeet-right"
          className="fill-[rgb(var(--brand-main))]"
        />
      </svg>
      <svg
        viewBox="0 0 222 34"
        aria-hidden="true"
        focusable="false"
        className={`min-w-0 fill-[rgb(var(--brand-wordmark))] ${
          isAuth ? 'h-[26px] w-[170px]' : 'h-[18px] w-[118px] max-[374px]:hidden'
        }`}
      >
        <use href="/brand/transmeet.svg#transmeet-wordmark" />
      </svg>
    </span>
  )
}
