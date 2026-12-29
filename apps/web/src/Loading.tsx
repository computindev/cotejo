/** Placeholder with the shape of what is coming, so nothing jumps when the data arrives. */
export function Loading({ label, blocks = 0, rows = 4 }: { label: string; blocks?: number; rows?: number }) {
  return (
    <div className="loading" role="status">
      <span className="sr-only">{label}</span>
      {blocks > 0 && (
        <div className="money-strip" aria-hidden="true">
          {Array.from({ length: blocks }, (_, i) => <i key={i} className="bone bone-block" />)}
        </div>
      )}
      <div className="bone-rows" aria-hidden="true">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="bone-row">
            <span><i className="bone" /><i className="bone bone-short" /></span>
            <i className="bone bone-amount" />
          </div>
        ))}
      </div>
    </div>
  );
}
