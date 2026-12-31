// The circular information button: a menu's explanation stays behind it, in a
// native popover, because the card has only one `.kh-pop` host.

import { useId, useRef, type ReactNode } from 'react';
import { InfoIcon } from './icons';

export function InfoButton({ about, children }: Readonly<{ about: string; children: ReactNode }>) {
  const id = useId();
  const popover = useRef<HTMLSpanElement>(null);
  // Escape closes only the explanation, not the menu that holds it.
  return <span onKeyDown={event => { if (event.key === 'Escape' && popover.current?.matches(':popover-open')) event.stopPropagation(); }}>
    <button type="button" className="kh-ib sm kh-info" aria-label={`About ${about}`} title={`About ${about}`} popoverTarget={id}><InfoIcon /></button>
    <span ref={popover} id={id} popover="auto" role="note" className="kh-info-pop">{children}</span>
  </span>;
}
