import mongoose, { Schema, Document } from 'mongoose';

export interface IProviderEvent extends Document {
  providerEventId: string;
  eventType: string;
  runId?: string;
  runRecipientId?: string;
  localMessageId?: string;
  providerMessageId?: string;
  templateName?: string;
  occurredAt: Date;
  source: 'webhook' | 'dispatcher' | 'demo';
  rawSummary: Record<string, unknown>;
  createdAt: Date;
}

const ProviderEventSchema = new Schema<IProviderEvent>(
  {
    providerEventId: { type: String, required: true, unique: true, index: true },
    eventType: { type: String, required: true, index: true },
    runId: { type: String, index: true },
    runRecipientId: { type: String, index: true },
    localMessageId: { type: String, index: true },
    providerMessageId: { type: String, index: true },
    templateName: { type: String },
    occurredAt: { type: Date, required: true, index: true },
    source: { type: String, enum: ['webhook', 'dispatcher', 'demo'], default: 'webhook' },
    rawSummary: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

export const ProviderEventModel = mongoose.model<IProviderEvent>('ProviderEvent', ProviderEventSchema);

