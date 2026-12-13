import express, { Router } from 'express';
import { replaceCookieFile, validCookieFile } from '../../utils/cookie-file.js';

const router = Router();
const readFile = express.raw({ type: 'application/octet-stream', limit: '1mb', inflate: false });

router.post('/api/cookies', (req, res) => {
    // A browser can send this custom header only from the panel's origin.
    if (req.get('X-StreamBot-Upload') !== 'cookies') {
        res.sendStatus(403);
        return;
    }
    readFile(req, res, err => {
        if (err) {
            res.status(err.status === 413 ? 413 : 400).json({ message: 'Upload a plain text file of up to 1 MiB.' });
            return;
        }
        if (!Buffer.isBuffer(req.body) || !validCookieFile(req.body)) {
            res.status(400).json({ message: 'Choose a Netscape cookies.txt file containing at least one cookie.' });
            return;
        }
        try {
            replaceCookieFile(req.body);
            res.json({ message: 'Cookies updated for new downloads.' });
        } catch {
            res.status(500).json({ message: 'Could not save cookies.txt.' });
        }
    });
});
export default router;
