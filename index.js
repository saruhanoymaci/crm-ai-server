/**
 * İSG Uygunsuzluk Tespit Mikroservisi
 * Gemini 1.5 Flash Entegrasyonu
 */

const express = require('express');
const { GoogleGenerativeAI } = require("@google/generative-ai");
const multer = require('multer');
const helmet = require('helmet');
const cors = require('cors');
const axios = require('axios');
require('dotenv').config();

const app = express();

// --- GÜVENLİK VE YAPILANDIRMA ---
app.use(helmet()); // HTTP başlıklarını güvenli hale getirir
app.use(cors());   // CRM veya .NET sisteminden erişim sağlar
app.use(express.json()); // JSON gövdelerini işler

const API_KEY = process.env.GEMINI_API_KEY;
const genAI = new GoogleGenerativeAI(API_KEY);

// Bellek üzerinden dosya yükleme (5MB Limit)
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 } 
});

// Ortak AI Analiz Fonksiyonu
async function runAIAnalysis(imageBuffer, mimeType, retries = 3) {
    // JSON modunu zorunlu kılan yapılandırma
    const model = genAI.getGenerativeModel({ 
        model: "gemini-2.5-flash",
        generationConfig: { responseMimeType: "application/json" }
    });

    const prompt = `
        Sen bir profesyonel İş Sağlığı ve Güvenliği (İSG) denetçisisin. 
        Görseldeki uygunsuzlukları (KKD eksikliği, tehlikeli istifleme, açık pano vb.) analiz et.
        Yanıtı MUTLAKA aşağıdaki JSON formatında dön:
        {
            "is_safe": boolean,
            "danger_detected": boolean,
            "violations": [
                {
                    "category": "KKD | ÇEVRE | EKİPMAN | ELEKTRİK",
                    "description": "Kısa ve net hata açıklaması",
                    "risk_level": "LOW | MEDIUM | HIGH",
                    "corrective_action": "Alınması gereken önlem"
                }
            ]
        }
    `;

    const imagePart = {
        inlineData: {
            data: imageBuffer.toString("base64"),
            mimeType: mimeType
        }
    };

    // 503 hatasına karşı "Retry" (Tekrar Deneme) Mekanizması
    for (let i = 0; i < retries; i++) {
        try {
            const result = await model.generateContent([prompt, imagePart]);
            return JSON.parse(result.response.text());
        } catch (error) {
            // Eğer hata 503 ise ve hala deneme hakkımız varsa bekle ve tekrar dene
            if (error.status === 503 && i < retries - 1) {
                const waitTime = (i + 1) * 2000; // 2sn, 4sn, 6sn bekleyerek atacak
                console.log(`[Uyarı] Gemini aşırı yüklü (503). ${waitTime/1000} saniye beklenip tekrar deneniyor... (Deneme: ${i + 1}/${retries - 1})`);
                await new Promise(resolve => setTimeout(resolve, waitTime));
                continue;
            }
            
            // Eğer hata 429 (Çok Fazla İstek / Kota Aşımı) ise
            if (error.status === 429) {
                // Bekleme süresi verilmişse (örn. '25s') al, yoksa manuel 30 sn yaz
                let delayInfo = "Yaklaşık 30 saniye";
                if (error.errorDetails) {
                    const retryInfo = error.errorDetails.find(d => d['@type'] === 'type.googleapis.com/google.rpc.RetryInfo');
                    if (retryInfo && retryInfo.retryDelay) delayInfo = retryInfo.retryDelay;
                }
                const errMessage = `Ücretsiz API limiti aşıldı (429 Too Many Requests). Lütfen ${delayInfo} bekleyip tekrar deneyin.`;
                console.error(errMessage);
                
                // Normal error fırlatarak catch bloğuna yakalatıyoruz
                const limitError = new Error(errMessage);
                limitError.status = 429;
                throw limitError;
            }

            // Başka bir hataysa veya deneme hakkı bittiyse hatayı fırlat
            throw error;
        }
    }
}

// --- ENDPOINT 1: DOSYA YÜKLEYEREK ANALİZ ---
app.post('/api/analyze-file', upload.single('image'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, error: 'Dosya seçilmedi.' });
        }

        const analysis = await runAIAnalysis(req.file.buffer, req.file.mimetype);
        res.json({ success: true, timestamp: new Date(), data: analysis });

    } catch (error) {
        console.error("Dosya Analiz Hatası (Status Catcher):", error.message || error);
        const status = error.status || 500;
        const msg = status === 429 ? error.message : 'Dosya işlenirken hata oluştu.';
        res.status(status).json({ success: false, error: msg });
    }
});

// --- ENDPOINT 2: URL ÜZERİNDEN ANALİZ ---
app.post('/api/analyze-url', async (req, res) => {
    try {
        const { imageUrl } = req.body;
        if (!imageUrl) {
            return res.status(400).json({ success: false, error: 'imageUrl gerekli.' });
        }

        // Görseli indir
        const response = await axios.get(imageUrl, { responseType: 'arraybuffer' });
        const contentType = response.headers['content-type'];

        if (!contentType.startsWith('image/')) {
            return res.status(400).json({ success: false, error: 'URL geçerli bir resim değil.' });
        }

        const analysis = await runAIAnalysis(Buffer.from(response.data), contentType);
        res.json({ success: true, timestamp: new Date(), data: analysis });

    } catch (error) {
        console.error("URL Analiz Hatası (Status Catcher):", error.message || error);
        const status = error.status || 500;
        const msg = status === 429 ? error.message : 'URL üzerinden görsel çekilemedi veya analiz edilemedi.';
        res.status(status).json({ success: false, error: msg });
    }
});

// Sağlık Kontrolü
app.get('/health', (req, res) => res.json({ status: 'up', time: new Date() }));

// Hata Yakalayıcı (Global Error Handler)
app.use((err, req, res, next) => {
    if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'Dosya çok büyük (Maks 5MB)' });
    }
    res.status(500).json({ error: err.message });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`==========================================`);
    console.log(`İSG AI Servisi http://localhost:${PORT} üzerinde çalışıyor`);
    console.log(`==========================================`);
});