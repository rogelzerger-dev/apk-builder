const express = require('express');
const cors = require('cors');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '25mb' }));

app.get('/', (req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'apk-builder',
    timestamp: new Date().toISOString()
  });
});

app.get('/health', (req, res) => {
  res.status(200).send('OK');
});

app.post('/build', (req, res) => {
  const { appName, htmlContent } = req.body || {};

  if (!appName || !htmlContent) {
    return res.status(400).json({
      error: 'Informe appName e htmlContent no corpo da requisição.'
    });
  }

  return res.status(202).json({
    status: 'queued',
    appName,
    message: 'Servidor apk-builder online e pronto para receber o fluxo de build.'
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`apk-builder a correr na porta ${PORT}`);
});
