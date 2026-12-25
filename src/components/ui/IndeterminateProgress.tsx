export default function IndeterminateProgress({
  label,
  className = '',
}: {
  label: string
  className?: string
}) {
  return (
    <div
      role="progressbar"
      aria-label={label}
      className={`h-1.5 max-w-full overflow-hidden rounded-full bg-accent-100 dark:bg-accent-950 ${className}`}
    >
      <div className="meeting-load-progress h-full w-1/3 rounded-full bg-accent-600 dark:bg-accent-400" />
    </div>
  )
}
