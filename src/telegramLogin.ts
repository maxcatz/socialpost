import { loginWithQr } from './sources/telegramApi.js';

loginWithQr()
    .then(() => process.exit(0))
    .catch((error: any) => {
        console.error(`❌ ${error.message}`);
        process.exit(1);
    });
