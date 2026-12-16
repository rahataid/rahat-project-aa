import { Injectable, Logger } from '@nestjs/common';
import { ApprovalRequest } from '@prisma/client';
import { TriggerType } from '@rumsan/connect';
import { CommsService } from '../comms/comms.service';
import { ApprovalLayer } from './approval-settings';

const ITEM_NAME: Record<ApprovalRequest['entityType'], string> = {
  PAYOUT: 'Payout',
  DISBURSEMENT: 'Disbursement',
};

const EMAILED_TYPES: ReadonlySet<ApprovalRequest['entityType']> = new Set([
  'DISBURSEMENT',
]);

const escapeHtml = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

@Injectable()
export class ApprovalNotifier {
  private readonly logger = new Logger(ApprovalNotifier.name);

  constructor(private readonly commsService: CommsService) {}

  async notifyLayer(
    request: ApprovalRequest,
    level: number,
    layer: ApprovalLayer
  ): Promise<void> {
    const item = ITEM_NAME[request.entityType];
    const subject = `${item} waiting for your approval – ${layer.label}`;
    const html = this.render([
      `A ${item.toLowerCase()} is waiting for approval at layer ${level} (${escapeHtml(layer.label)}).`,
      `Reference: ${escapeHtml(request.entityUuid)}`,
      `Requested by: ${escapeHtml(request.requestedByName ?? 'Unknown')}`,
      'Review it in the Rahat dashboard.',
    ]);
    await this.send(layer.notifyEmails, subject, html, request);
  }

  async notifyRequester(
    request: ApprovalRequest,
    outcome: 'APPROVED' | 'REJECTED',
    reason?: string
  ): Promise<void> {
    if (!request.requestedByEmail) return;
    const item = ITEM_NAME[request.entityType];
    const verb = outcome === 'APPROVED' ? 'approved' : 'rejected';
    const lines = [
      `Your ${item.toLowerCase()} request has been ${verb}.`,
      `Reference: ${escapeHtml(request.entityUuid)}`,
    ];
    if (reason) lines.push(`Reason: ${escapeHtml(reason)}`);
    if (outcome === 'APPROVED' && request.entityType === 'DISBURSEMENT') {
      lines.push('It can now be disbursed.');
    }
    await this.send(
      [request.requestedByEmail],
      `${item} ${verb}`,
      this.render(lines),
      request
    );
  }

  private render(lines: string[]): string {
    return lines.map((line) => `<p>${line}</p>`).join('');
  }

  private async send(
    addresses: string[],
    subject: string,
    html: string,
    request: ApprovalRequest
  ): Promise<void> {
    if (!addresses.length || !EMAILED_TYPES.has(request.entityType)) return;
    try {
      const transport = await this.commsService.getEmailTransportId();
      await this.commsService.broadcast.create({
        transport,
        addresses,
        maxAttempts: 3,
        trigger: TriggerType.IMMEDIATE,
        message: { content: html, meta: { subject } },
        options: {},
      });
    } catch (error) {
      this.logger.error(
        `Approval email for request ${request.uuid} failed: ${
          (error as Error)?.message ?? JSON.stringify(error)
        }`
      );
    }
  }
}
