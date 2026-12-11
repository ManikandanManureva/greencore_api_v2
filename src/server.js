const express = require('express');
const cors = require('cors');
const path = require('path');
require('dotenv').config();

if (!process.env.JWT_SECRET || String(process.env.JWT_SECRET).trim() === '') {
  console.error('FATAL: JWT_SECRET is not set in .env');
  process.exit(1);
}

const authRoutes = require('./routes/auth');
const productionRoutes = require('./routes/production');
const inventoryRoutes = require('./routes/inventory');
const partsRoutes = require('./routes/parts');
const partsInventoryRoutes = require('./routes/parts-inventory');
const sparePartsRoutes = require('./routes/spareparts');
const finishedGoodsRoutes = require('./routes/finished-goods');
const qcLabRoutes = require('./routes/qc-lab');
const qcReturnBagRoutes = require('./routes/qc-return-bags');
const procurementRoutes = require('./routes/procurement');
const procurementMailRoutes = require('./routes/procurement-mail');
const packingRoutes = require('./routes/packing');
const packingMailRoutes = require('./routes/packing-mail');
const paymentsRoutes = require('./routes/payments');
const usersRoutes = require('./routes/users');

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware — expose headers so browser JS can read filename / row count on cross-origin export
app.use(
  cors({
    exposedHeaders: [
      'Content-Disposition',
      'X-Export-Row-Count',
      'X-Export-Truncated',
    ],
  }),
);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Uploaded batch photos — served as static files, e.g. /uploads/production/<file>.jpg
app.use('/uploads', express.static(path.join(__dirname, '..', 'uploads')));

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({
    success: true,
    message: 'Greencore API V2 is running',
    timestamp: new Date().toISOString()
  });
});

// Database health check (for debugging 500 on login)
app.get('/health/db', async (req, res) => {
  try {
    const pool = require('./config/database');
    await pool.query('SELECT 1');
    res.json({ success: true, message: 'Database connection OK' });
  } catch (err) {
    console.error('Health DB error:', err.message);
    res.status(500).json({
      success: false,
      message: 'Database connection failed',
      error: process.env.NODE_ENV === 'production' ? undefined : err.message
    });
  }
});

// API Routes (mount both so /auth and /api/auth work – app uses /auth on EC2, /api/auth on localhost)
app.use('/api/auth', authRoutes);
app.use('/auth', authRoutes);
app.use('/api/production', productionRoutes);
app.use('/production', productionRoutes);
app.use('/api/inventory', inventoryRoutes);
app.use('/inventory', inventoryRoutes);
app.use('/api/parts', partsRoutes);
app.use('/parts', partsRoutes);
app.use('/api/parts-inventory', partsInventoryRoutes);
app.use('/parts-inventory', partsInventoryRoutes);
// Packing Material documents (approval email links first: token in the URL, no JWT)
app.use('/api/packing/mail', packingMailRoutes);
app.use('/packing/mail', packingMailRoutes);
app.use('/api/packing', packingRoutes);
app.use('/packing', packingRoutes);
app.use('/api/spareparts', sparePartsRoutes);
app.use('/spareparts', sparePartsRoutes);
app.use('/api/finished-goods', finishedGoodsRoutes);
app.use('/finished-goods', finishedGoodsRoutes);
// Email approval links (token in the URL, no JWT) — must be mounted before the authenticated router.
app.use('/api/procurement/mail', procurementMailRoutes);
app.use('/procurement/mail', procurementMailRoutes);
app.use('/api/procurement', procurementRoutes);
app.use('/procurement', procurementRoutes);
// Payment Request (finance → vendor payments)
app.use('/api/payments', paymentsRoutes);
app.use('/payments', paymentsRoutes);
// Return bags first: QC Lab's router guards everything under /qc-lab with qc_lab only, and PPIC
// (Production) users log return bags too.
app.use('/api/qc-lab/return-bags', qcReturnBagRoutes);
app.use('/qc-lab/return-bags', qcReturnBagRoutes);
app.use('/api/qc-lab', qcLabRoutes);
app.use('/qc-lab', qcLabRoutes);
app.use('/api/users', usersRoutes);
app.use('/users', usersRoutes);

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: 'Route not found'
  });
});

// Error handler
app.use((err, req, res, next) => {
  console.error('Error:', err);
  res.status(500).json({
    success: false,
    message: 'Internal server error'
  });
});

// Start server
app.listen(PORT, () => {
  console.log(`🚀 Greencore API V2 server running on http://localhost:${PORT}`);
  console.log(`📊 Environment: ${process.env.NODE_ENV || 'development'}`);
});

module.exports = app;
