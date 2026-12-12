import mongoose, { Schema, Document } from 'mongoose';

export interface IShortLink extends Document {
  shortCode: string;
  targetUrl: string;
  campaignId: string;
  draftId?: string;
  createdBy?: {
    userId: string;
    name: string;
    email: string;
  };
  clickCount: number;
  lastClickedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const ShortLinkSchema = new Schema<IShortLink>(
  {
    shortCode: { type: String, required: true, unique: true, index: true },
    targetUrl: { type: String, required: true },
    campaignId: { type: String, required: true, index: true },
    draftId: { type: String },
    createdBy: {
      userId: { type: String },
      name: { type: String },
      email: { type: String },
    },
    clickCount: { type: Number, default: 0 },
    lastClickedAt: { type: Date },
  },
  { timestamps: true }
);

export const ShortLinkModel = mongoose.model<IShortLink>('ShortLink', ShortLinkSchema);

