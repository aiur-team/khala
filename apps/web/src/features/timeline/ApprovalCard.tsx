import { useState, type ReactNode } from 'react';
import type { Approval } from '@khala/contracts/m1/channel-event';
import { clockLabel, type TimeOptions } from '../../ui/khala/format-time';
import './approval-card.css';

export type ApprovalDecision = 'approved' | 'denied';
/** What the timeline needs to show and answer approval requests; both sides of the rule compare Matrix user IDs. */
export type ApprovalsPort = Readonly<{
  viewerUserId: string | undefined;
  userIdOf(participantId: string): string | undefined;
  nameOf(userId: string): string | undefined;
  decide?(request: string, decision: ApprovalDecision): Promise<'sent' | 'failed'>;
}>;

/** One request. Only the person it asks gets buttons, and only a decision that passed `foldApprovals` is shown. */
export function ApprovalCard({ approval, url, asker, port, blocked, timeOptions, onShowAbout }: Readonly<{
  approval: Approval; url?: string | undefined; asker: ReactNode; port: ApprovalsPort; blocked: boolean;
  timeOptions?: TimeOptions; onShowAbout?: (() => void) | undefined;
}>) {
  const [sent, setSent] = useState<ApprovalDecision | null>(null);
  const [failed, setFailed] = useState(false);
  const forViewer = approval.to !== '' && approval.to === port.viewerUserId;
  const approver = forViewer ? 'you' : port.nameOf(approval.to) ?? (approval.to || 'someone');
  const time = (at: string) => <time dateTime={at}>{clockLabel(new Date(at), timeOptions)}</time>;
  const decide = async (decision: ApprovalDecision) => {
    setSent(decision);
    setFailed(false);
    if (await port.decide!(approval.request, decision) === 'sent') return;
    setSent(null);
    setFailed(true);
  };
  const { decision } = approval;
  return <li data-event-id={approval.request} className="kh-approval" data-state={decision?.value ?? 'waiting'}>
    <section aria-label={`Approval request: ${approval.summary}`}>
      <p className="kh-approval__who"><span>{asker} asks {forViewer ? 'for your approval' : `${approver} for approval`}</span>{time(approval.at)}</p>
      <p className="kh-approval__summary" dir="auto">{approval.summary}</p>
      {url ? <a className="kh-approval__link" href={url} target="_blank" rel="noopener noreferrer">{url}</a> : null}
      {approval.detail ? <details>
        <summary>Full request</summary>
        <pre dir="auto">{approval.detail}</pre>
      </details> : null}
      <div className="kh-approval__foot">
        {decision ? <p role="status"><b>{decision.value === 'approved' ? 'Approved' : 'Denied'}</b> by {approver}, {time(decision.at)}</p>
          : forViewer && port.decide ? <>
            <button type="button" className="kh-btn pri" disabled={blocked || sent !== null} onClick={() => void decide('approved')}>{sent === 'approved' ? 'Approving…' : 'Approve'}</button>
            <button type="button" className="kh-btn" disabled={blocked || sent !== null} onClick={() => void decide('denied')}>{sent === 'denied' ? 'Denying…' : 'Deny'}</button>
          </> : <p>Waiting for {approver}</p>}
        {onShowAbout ? <button type="button" className="kh-approval__show" onClick={onShowAbout}>Show in channel</button> : null}
      </div>
      {failed ? <p role="alert" className="kh-approval__error">Your answer was not sent. Try again.</p> : null}
    </section>
  </li>;
}
