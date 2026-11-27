import mongoose from "mongoose";
import { encryptSecret, decryptSecret } from '../utils/secretBox.js';

// Provider tokens are encrypted at rest (AES-256-GCM, TOKEN_ENCRYPTION_KEY): the setter encrypts on save, the getter
// decrypts on read, so the rest of the code keeps using plain `doc.access_token` / `doc.refresh_token`.
const tokenSchema = new mongoose.Schema({
    worxstreamUserId: {
        type: Number,
        required: true,
    },
    email: {
        type: String,
        required: true,
    },
    provider:{
        type: String,
        required: true,
        enum: ["outlook"],
    },
    access_token: {
        type: String,
        required: true,
        set: encryptSecret,
        get: decryptSecret,
    },
    refresh_token: {
        type: String,
        required: true,
        set: encryptSecret,
        get: decryptSecret,
    },
    expires_in: {
        type: Number,
        required: true,
    },
    timestamp: {
        type: Number,
        required: true,
    },
},
{timestamps: true}
);

tokenSchema.index({ worxstreamUserId: 1, email: 1, provider: 1 }, { unique: true });

export default mongoose.model('Token', tokenSchema);
