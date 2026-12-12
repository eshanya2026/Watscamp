import mongoose, { Schema, Document } from 'mongoose';

export interface IMessageVersion extends Document {
  versionId: string;
  campaignId: string;
  prefix?: string;
  title: string;
  heading: string;
  body: string;
  footer: string;
  templateMode: 'dynamic' | 'fixed';
  providerTemplateName: string;
  lockedHeader?: string;
  lockedBodyPrefix?: string;
  lockedBodySuffix?: string;
  lockedFooter?: string;
  parameters: Array<{ name: string; value: string }>;
  mediaAttachment?: {
    kind: string;
    fileName: string;
    mimeType?: string;
    url: string;
  } | null;
  compiledText: string;
  contentHash: string;
  createdBy: {
    userId: string;
    name: string;
    email: string;
  };
  createdAt: Date;
}

const MessageVersionSchema = new Schema<IMessageVersion>(
  {
    versionId: { type: String, required: true, unique: true, index: true },
    campaignId: { type: String, required: true, index: true },
    prefix: { type: String, default: '' },
    title: { type: String, required: true },
    heading: { type: String, default: '' },
    body: { type: String, required: true },
    footer: { type: String, default: '' },
    templateMode: { type: String, enum: ['dynamic', 'fixed'], default: 'dynamic' },
    providerTemplateName: { type: String, required: true, index: true },
    lockedHeader: { type: String },
    lockedBodyPrefix: { type: String },
    lockedBodySuffix: { type: String },
    lockedFooter: { type: String },
    parameters: [
      {
        name: { type: String, required: true },
        value: { type: String, required: true },
      },
    ],
    compiledText: { type: String, required: true },
    mediaAttachment: { type: Schema.Types.Mixed, default: null },
    contentHash: { type: String, required: true, index: true },
    createdBy: {
      userId: { type: String, required: true },
      name: { type: String, required: true },
      email: { type: String, required: true },
    },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

export const MessageVersionModel = mongoose.model<IMessageVersion>('MessageVersion', MessageVersionSchema);

