import { Router, type Request, type Response, type NextFunction } from 'express';
import { db } from '../prisma/db';
import { HttpError } from '../lib/http-error';
import { authenticate } from '../middleware/auth.middleware';

const router = Router();

function formatTimeline(requiredDate: unknown): string {
  if (!requiredDate) return 'Within 30 days';
  const raw = typeof requiredDate === 'string' || typeof requiredDate === 'number'
    ? requiredDate
    : String(requiredDate);
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? 'Within 30 days' : d.toLocaleDateString('en-IN');
}

// ─── GET /api/buyer/requests — list bulk buyer requests ──────────────────────
router.get('/buyer/requests', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const [inquiries, products] = await Promise.all([
      db.orm.public.B2BInquiry.all(),
      db.orm.public.Product.all(),
    ]);
    const productById = new Map(products.map((p) => [p.id, p]));

    const requests = inquiries.map((inq) => {
      const product = productById.get(inq.productId);
      const targetPrice = inq.targetPrice ?? 0;

      return {
        id: inq.id,
        buyerId: inq.buyerId,
        buyerName: 'Verified Wholesale Buyer',
        buyerLocation: inq.deliveryLocation || 'India',
        buyerBadge: 'Verified Wholesale Buyer',
        title:
          inq.message?.split('\n')[0]?.replace(/^\[.*?\]\s*/, '') ||
          (product ? `Bulk Order: ${product.name}` : 'Bulk Craft Requirement'),
        category: product?.category || 'Handicrafts',
        quantity: inq.quantity,
        targetPrice,
        totalBudget: targetPrice * inq.quantity,
        timeline: formatTimeline(inq.requiredDate),
        description: inq.message || '',
        requirements: [
          'GI Tag certification preferred',
          'Consistent batch coloring',
          'Export quality standard packaging',
        ],
        artisanId: inq.artisanId,
        productId: inq.productId,
        status: inq.status,
        createdAt: String(inq.createdAt),
      };
    });

    res.json(requests);
  } catch (err) {
    next(err);
  }
});

// ─── GET /api/buyer/requests/:id — get request detail ─────────────────────────
router.get('/buyer/requests/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = Number(req.params.id);
    if (Number.isNaN(id)) throw new HttpError(400, 'Invalid request ID.');

    const inq = await db.orm.public.B2BInquiry.where({ id }).first();
    if (!inq) throw new HttpError(404, 'Buyer request not found.');

    const product = await db.orm.public.Product.where({ id: inq.productId }).first();
    const targetPrice = inq.targetPrice ?? 0;

    res.json({
      id: inq.id,
      buyerId: inq.buyerId,
      buyerName: 'Verified Wholesale Buyer',
      buyerLocation: inq.deliveryLocation || 'India',
      buyerBadge: 'Verified Wholesale Buyer',
      title: inq.message?.split('\n')[0] || 'Bulk Requirement',
      category: product?.category || 'Handicrafts',
      quantity: inq.quantity,
      targetPrice,
      totalBudget: targetPrice * inq.quantity,
      timeline: formatTimeline(inq.requiredDate),
      description: inq.message || '',
      requirements: ['Consistent quality', 'Safe transit packaging'],
      artisanId: inq.artisanId,
      productId: inq.productId,
      status: inq.status,
      createdAt: String(inq.createdAt),
    });
  } catch (err) {
    next(err);
  }
});

// ─── POST /api/buyer/requests — post new bulk request ────────────────────────
router.post('/buyer/requests', authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const buyerId = req.user!.id;
    const {
      title,
      quantity = 50,
      targetPrice = 1000,
      timeline,
      description,
      deliveryLocation,
      productId,
      artisanId,
    } = req.body;

    if (!title || typeof title !== 'string') {
      throw new HttpError(400, 'title is required.');
    }

    const parsedQty = Number(quantity);
    if (!Number.isFinite(parsedQty) || parsedQty <= 0) {
      throw new HttpError(400, 'quantity must be a positive number.');
    }

    const product = productId
      ? await db.orm.public.Product.where({ id: Number(productId) }).first()
      : await db.orm.public.Product.all().first();
    const artisan = artisanId
      ? await db.orm.public.Artisan.where({ id: Number(artisanId) }).first()
      : await db.orm.public.Artisan.all().first();

    if (!product || !artisan) {
      throw new HttpError(400, 'A valid product and artisan are required to create a buyer request.');
    }

    const inq = await db.orm.public.B2BInquiry.create({
      buyerId,
      artisanId: artisan.id,
      productId: product.id,
      quantity: parsedQty,
      targetPrice: targetPrice != null ? Number(targetPrice) : 1000,
      deliveryLocation: deliveryLocation || 'India',
      message: `${title}\n${description || ''}\nTimeline: ${timeline || '30 days'}`,
      status: 'PENDING',
    });

    res.status(201).json({
      ...inq,
      title,
      message: 'Buyer bulk request posted successfully',
    });
  } catch (err) {
    next(err);
  }
});

// ─── POST /api/offers — artisan sends offer on buyer request ─────────────────
router.post('/offers', authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { requestId, pricePerUnit, deliveryDays, notes } = req.body;
    const inquiryId = Number(requestId);
    if (!requestId || Number.isNaN(inquiryId)) {
      throw new HttpError(400, 'Valid requestId is required.');
    }

    const inquiry = await db.orm.public.B2BInquiry.where({ id: inquiryId }).first();
    if (!inquiry) {
      throw new HttpError(404, 'Buyer request not found.');
    }

    const price = Number(pricePerUnit);
    const days = Number(deliveryDays);
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(days) || days <= 0) {
      throw new HttpError(400, 'pricePerUnit and deliveryDays must be positive numbers.');
    }

    const offerLine = `[OFFER by user ${req.user!.id}: ₹${price}/unit, ${days} days${notes ? ` — ${String(notes).trim()}` : ''}]`;
    const updatedMessage = [inquiry.message, offerLine].filter(Boolean).join('\n');

    await db.orm.public.B2BInquiry.where({ id: inquiryId }).update({
      message: updatedMessage,
      targetPrice: price,
    });

    res.status(201).json({
      requestId: inquiryId,
      artisanUserId: req.user!.id,
      pricePerUnit: price,
      deliveryDays: days,
      notes: notes || '',
      status: 'PENDING',
      message: 'Offer submitted successfully to the buyer',
    });
  } catch (err) {
    next(err);
  }
});

export default router;
