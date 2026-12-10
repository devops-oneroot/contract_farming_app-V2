import { Ionicons } from '@expo/vector-icons';
import DateTimePicker from '@react-native-community/datetimepicker';
import { Image } from 'expo-image';
import * as ImageManipulator from 'expo-image-manipulator';
import * as Location from 'expo-location';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { usePostHog } from 'posthog-react-native';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Linking,
  // Core Image, not expo-image: expo-image does not reliably paint a local
  // file:// preview straight off the camera, which left the slots blank.
  Image as RNImage,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native';
import { TextInput } from '@/components/exo-text';
import { SafeAreaView } from '@/components/safe-area-view';

import { ScreenHeader } from '@/components/screen-header';
import { usePaymentProof } from '@/components/payment-proof';
import { CameraCapture } from '@/components/camera-capture';
import { TappablePhoto } from '@/components/tappable-photo';
import { ThemedText } from '@/components/themed-text';
import { Brand, Spacing } from '@/constants/theme';
import { useAuth } from '@/context/auth';
import { useContentWidth } from '@/hooks/use-content-width';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { useKeyboardHeight } from '@/hooks/use-keyboard-height';
import { useTheme } from '@/hooks/use-theme';
import { api, Crop, PaymentMethod, Product, ProductSale } from '@/lib/api';
import { asDecimal, asNote, LIMITS } from '@/lib/validation';
import { FieldError } from '@/components/field-error';
import { useFieldErrors } from '@/hooks/use-field-errors';

/** The company's UPI QR (Axis Bank, ONE ROOT.FARM), shown when the buyer pays by UPI. */
const UPI_QR = require('@/assets/images/brand/upi-qr.jpeg');
const PAYMENT_OPTIONS: { key: PaymentMethod; label: string; icon: keyof typeof Ionicons.glyphMap }[] = [
  { key: 'cash', label: 'Cash', icon: 'cash-outline' },
  { key: 'upi', label: 'UPI', icon: 'qr-code-outline' },
];

const GREEN = Brand.primary;
const GREEN_SURFACE = Brand.surface;

type Step = 'pick' | 'confirm';

/**
 * productId → what the agronomist is giving. Prices start at the catalog price,
 * and each product carries its own before-photo of the crop. The matching
 * after-photo is taken on a follow-up visit a week later, from the farmer's page.
 */
type Line = {
  qty: number;
  /** The catalog price for this size, as listed. Shown, never edited. */
  price: string;
  /**
   * The rate actually agreed on the field, when it differs from the catalog.
   * Empty means "charge the catalog price". Kept as a string like the discount,
   * so the box can be cleared mid-edit without snapping to 0.
   */
  landingRate: string;
  /**
   * A discount on this product, as typed. Kept as a string so the field can be
   * empty while being edited rather than snapping to 0 on every keystroke.
   */
  discount: string;
  discountType: DiscountType;
  before: string | null;
};

type DiscountType = 'rs' | 'pct';

/**
 * One thing that can go in the basket: a product sold in one size, or ONE size
 * of a product that comes in several. The 500 ml and the 5 L of the same
 * pesticide are two offers, and two lines on the bill.
 *
 * Shaped like a Product on purpose — `_id`, `name`, `unit`, `price`,
 * `imageUrl` — so the basket, the photo slots and the totals read an offer
 * exactly as they used to read a product. `unit` carries the size's label,
 * which is what the bill prints after the name.
 */
type Offer = {
  _id: string;
  productId: string;
  variantId: string | null;
  name: string;
  unit: string;
  price: number;
  imageUrl: string;
  /** Whether its price carries 5% GST, set per product from the dashboard. */
  gst: boolean;
};

const offerId = (productId: string, variantId: string | null | undefined) =>
  variantId ? `${productId}:${variantId}` : productId;

const money = (n: number) =>
  `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * The chosen day at noon.
 *
 * A day picked from a calendar has no time of its own, and midnight is a bad
 * one to invent: five and a half hours of IST offset either side of it is
 * enough to file the sale on the day before or the day after, depending on
 * whose clock reads it. Midday is far from both edges.
 */
const atMidday = (d: Date) =>
  new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12, 0, 0, 0);

const dayLabel = (d: Date) =>
  d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });

/** GST on farm inputs: 5% in total, split evenly between CGST and SGST. */
const GST_RATE = 0.05;
/**
 * GST on courier and packaging: 18%. A different supply from the products it
 * travels with, taxed at its own rate, so the bill carries it as its own
 * group rather than folding it into the 5% line.
 */
const CHARGES_GST_RATE = 0.18;

/**
 * The tax already inside a price, at a given rate.
 *
 * The price on a product is what the farmer pays — the figure agreed out loud
 * on the farm — so the split works backwards out of it rather than adding to
 * it. Charging 2.5% of the inclusive price instead would collect slightly too
 * much and leave the total no longer matching what was quoted.
 *
 * SGST is taken as the remainder, not calculated again, so the three parts
 * always add back to the total instead of drifting a paisa on rounding.
 */
function gstSplit(total: number, rate: number = GST_RATE) {
  const round = (n: number) => Math.round(n * 100) / 100;
  const taxable = round(total / (1 + rate));
  const cgst = round(taxable * (rate / 2));
  return { taxable, cgst, sgst: round(total - taxable - cgst) };
}

/**
 * What one line comes to, discount included.
 *
 * Capped at the line: a discount bigger than the product being sold would make
 * the line negative and quietly take money off the rest of the basket. The
 * server caps it the same way and recomputes from scratch, so this is what the
 * agronomist sees rather than what anyone is charged on.
 */
/**
 * The rate a line is charged at: the landing rate when one was entered, else
 * the catalog price. Nothing else on this screen may pick between the two.
 */
function rateOf(line: Line) {
  const landing = Number(line.landingRate);
  return landing > 0 ? landing : Number(line.price) || 0;
}

/**
 * A rupee discount on a line is PER UNIT — "₹10 off" means ₹10 off each one,
 * so it grows with the quantity the way a percentage already does. Typed once,
 * it stays right when the agronomist bumps the count afterwards.
 */
function lineDiscountTotal(line: Line) {
  const entered = Math.max(0, Number(line.discount) || 0);
  return line.discountType === 'pct' ? entered : entered * line.qty;
}

function lineMath(line: Line) {
  const round = (n: number) => Math.round(n * 100) / 100;
  const gross = round(line.qty * rateOf(line));
  const entered = Math.max(0, Number(line.discount) || 0);
  const off = Math.min(
    gross,
    round(
      line.discountType === 'pct'
        ? (gross * Math.min(entered, 100)) / 100
        : lineDiscountTotal(line)
    )
  );
  return { gross, off, net: round(gross - off) };
}

/** Rough, and deliberately so: "3 months ago" is what an agent needs, not a date. */
function since(iso: string) {
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return `${days} days ago`;
  const months = Math.round(days / 30);
  return months <= 1 ? '1 month ago' : `${months} months ago`;
}

/** Must match AFTER_PHOTO_DAYS in the backend's productSale controller. */
const AFTER_PHOTO_DAYS = 7;

/** Camera frames are 12 MP+; send something a field connection can carry. */
async function shrink(uri: string) {
  try {
    const out = await ImageManipulator.manipulateAsync(uri, [{ resize: { width: 1080 } }], {
      compress: 0.6,
      format: ImageManipulator.SaveFormat.JPEG,
    });
    return out.uri;
  } catch {
    return uri; // never lose the shot because the resize failed
  }
}

/**
 * Agronomist sells products to a farmer out on the farm.
 *
 * Two steps, quick-commerce style: build a basket from the product grid, then
 * confirm quantities and prices and photograph the crop before and after.
 */
/** "In hand: 12" - green with stock, red at none. */
function InHandTag({ qty }: { qty: number }) {
  const none = qty <= 0;
  return (
    <ThemedText
      type="small"
      style={{ marginTop: 2, fontSize: 11, fontWeight: '700', color: none ? Brand.danger : Brand.primary }}>
      {none ? 'Not in your stock' : `In hand: ${qty}`}
    </ThemedText>
  );
}

export default function GiveProductScreen() {
  const theme = useTheme();
  const scheme = useColorScheme();
  const router = useRouter();
  const posthog = usePostHog();
  // Payment proof after the sale: camera or gallery.
  const proof = usePaymentProof();
  const { user } = useAuth();
  const { height } = useWindowDimensions();
  const width = useContentWidth();
  const screenBg = scheme === 'dark' ? theme.background : GREEN_SURFACE;

  const params = useLocalSearchParams<{
    farmerId?: string;
    farmerName?: string;
    fpoId?: string;
    fpoName?: string;
    /** The FPO's crop names, comma-separated. It has no Crop records. */
    fpoCrops?: string;
    /**
     * '1' when an old sale is being written up after the fact, reached from
     * Products given rather than from the buyer's own page.
     */
    backdate?: string;
  }>();
  const farmerId = params.farmerId ?? '';
  /**
   * Selling to an FPO instead of a farmer.
   *
   * The whole screen works the same either way, with two differences an FPO
   * forces: it has no Crop records — only the names of crops it deals in — and
   * no single field to photograph, so the proof shots are optional. Everything
   * else, including the bill and the discounts, is identical.
   */
  const fpoId = params.fpoId ?? '';
  const toFpo = !!fpoId;
  const buyerId = fpoId || farmerId;
  const buyerName = (toFpo ? params.fpoName : params.farmerName) || (toFpo ? 'this FPO' : 'this farmer');
  /** An FPO's crops are names, chosen from what it deals in. */
  const fpoCropNames = (params.fpoCrops ?? '').split(',').map((c) => c.trim()).filter(Boolean);
  const [cropName, setCropName] = useState<string | null>(null);

  /**
   * Writing up a sale that already happened.
   *
   * Two things change, and nothing else: the day has to be asked for rather
   * than taken from the clock, and the before-photos stop being required. The
   * crop was handed over weeks ago; there is nothing left to photograph, and
   * demanding a shot would either block the record or invite a fake one.
   */
  const backdating = params.backdate === '1';
  const [soldAt, setSoldAt] = useState<Date | null>(null);
  const [datePicker, setDatePicker] = useState(false);

  // Two per row, inside the screen's horizontal padding.
  const cardW = (width - Spacing.four * 2 - Spacing.three) / 2;

  const [crops, setCrops] = useState<Crop[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  /**
   * The product whose detail sheet is open — what it is, what it is for, and
   * every size with its price on one screen. The card is deliberately small;
   * this is where someone goes to actually read about it.
   */
  const [detailFor, setDetailFor] = useState<Product | null>(null);
  const [past, setPast] = useState<ProductSale[]>([]);
  const [loading, setLoading] = useState(true);

  const [step, setStep] = useState<Step>('pick');
  const [cropId, setCropId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [cart, setCart] = useState<Record<string, Line>>({});
  const [notes, setNotes] = useState('');
  /**
   * How the buyer paid. Nothing is ticked to start with, so the agent has to
   * answer rather than leave a default standing; UPI opens the company QR.
   */
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod | null>(null);
  const [qrOpen, setQrOpen] = useState(false);
  // Which product we are photographing.
  const [cameraFor, setCameraFor] = useState<string | null>(null);
  /**
   * A discount on the basket as a whole. Kept apart from the per-product ones
   * because it is agreed as one thing — "call it two thousand" — and splitting
   * it across the products would invent per-product prices nobody said.
   */
  const [saleDiscount, setSaleDiscount] = useState('');
  const [saleDiscountType, setSaleDiscountType] = useState<DiscountType>('rs');
  /** Courier / packaging / other charges, as typed. Rupees, GST-inclusive. */
  const [otherCharges, setOtherCharges] = useState('');
  const [coords, setCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [saving, setSaving] = useState(false);
  const confirmScrollRef = useRef<ScrollView>(null);
  const keyboardHeight = useKeyboardHeight();
  const [notesFocused, setNotesFocused] = useState(false);

  // Scroll once the keyboard's height has actually been added to the content —
  // scrolling on focus alone races the padding and lands short.
  useEffect(() => {
    if (notesFocused && keyboardHeight > 0) confirmScrollRef.current?.scrollToEnd({ animated: true });
  }, [notesFocused, keyboardHeight]);
  const [error, setError] = useState<string | null>(null);
  /**
   * What this agent holds, per product and size - stock the office distributed
   * to them. Null until loaded, or when their stock is not being counted yet
   * (then there is no limit to show, and the server does not check either).
   */
  const [stockHeld, setStockHeld] = useState<Map<string, number> | null>(null);
  /** In hand for an offer, or null when stock is not being counted. */
  const inHand = (o: Offer) => (stockHeld ? stockHeld.get(o._id) ?? 0 : null);

  const crop = crops.find((c) => c._id === cropId) ?? null;

  /** Every product flattened to its sellable sizes. */
  const offers = useMemo<Offer[]>(
    () =>
      products.flatMap((p): Offer[] =>
        p.variants && p.variants.length > 0
          ? p.variants.map((v) => ({
              _id: offerId(p._id, v._id),
              productId: p._id,
              variantId: v._id,
              name: p.name,
              unit: v.label,
              price: v.price,
              imageUrl: p.imageUrl,
              gst: !!p.gstEnabled,
            }))
          : [
              {
                _id: p._id,
                productId: p._id,
                variantId: null,
                name: p.name,
                unit: p.unit,
                price: p.price ?? 0,
                imageUrl: p.imageUrl,
                gst: !!p.gstEnabled,
              },
            ]
      ),
    [products]
  );

  useEffect(() => {
    if (!buyerId) return;
    (async () => {
      try {
        // Their stock: shown on every product, and the cart cannot go past it.
        if (user) {
          api
            .myStock(user._id)
            .then((s) =>
              setStockHeld(s.since ? new Map(s.lines.map((l) => [offerId(l.product, l.variant), l.inHand])) : null)
            )
            .catch(() => setStockHeld(null));
        }
        const [cropList, productList, saleList] = await Promise.all([
          // An FPO has no Crop records — its crops are names on the FPO itself.
          toFpo ? Promise.resolve([] as Crop[]) : api.listCrops(farmerId),
          api.listProducts(),
          // History is context, not a prerequisite: never block the sale on it.
          api
            .listProductSales(toFpo ? { fpoId } : { farmerId })
            .catch(() => [] as ProductSale[]),
        ]);
        setCrops(cropList);
        setProducts(productList);
        setPast(saleList);
        // One crop means there is nothing to choose — pick it for them.
        if (cropList.length === 1) setCropId(cropList[0]._id);
        if (toFpo && fpoCropNames.length === 1) setCropName(fpoCropNames[0]);
      } catch (e: any) {
        setError(e?.message || 'Could not load the crops and products.');
      } finally {
        setLoading(false);
      }
    })();
  }, [buyerId]);

  // Stamp where the sale happened. Best-effort: a missing fix must not block it.
  useEffect(() => {
    (async () => {
      try {
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (status !== 'granted') return;
        const pos = await Location.getCurrentPositionAsync({});
        setCoords({ lat: pos.coords.latitude, lng: pos.coords.longitude });
      } catch {
        // no location — the sale is still valid
      }
    })();
  }, []);

  // Products for the chosen crop plus the general ones, narrowed by the search
  // box. Mirrors the backend's `?crop=` filter, done here so switching crop or
  // typing costs no request.
  /**
   * The sizes this agent can actually hand over. Once their stock is counted,
   * only what the office allocated to them and they still hold - nothing they
   * would be refused at the end. Until then (stock never allocated to them),
   * every size, as before.
   */
  const sellable = useMemo(
    () => (stockHeld ? offers.filter((o) => (stockHeld.get(o._id) ?? 0) > 0) : offers),
    [offers, stockHeld]
  );

  const shown = useMemo(() => {
    const name = crop?.name.toLowerCase();
    const q = query.trim().toLowerCase();
    const held = stockHeld ? new Set(sellable.map((o) => o.productId)) : null;
    return products.filter((p) => {
      if (held && !held.has(p._id)) return false;
      if (name && p.crops?.length && !p.crops.some((c) => c.toLowerCase() === name)) return false;
      if (q && !`${p.name} ${p.description}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [products, crop, query, stockHeld, sellable]);

  /**
   * What this farmer has already been given, newest first, one entry per
   * product rather than one per sale — an agent about to hand something over
   * needs "has he had this before, and how long ago", not a ledger. Repeats are
   * counted instead of repeated, since a product given four times is the single
   * most useful thing on the strip.
   */
  const givenBefore = useMemo(() => {
    const byProduct = new Map<
      string,
      { name: string; unit: string; imageUrl: string; qty: number; at: string; times: number }
    >();
    const newestFirst = [...past].sort(
      (a, b) => new Date(b.soldAt).getTime() - new Date(a.soldAt).getTime()
    );
    for (const sale of newestFirst) {
      for (const it of sale.items) {
        // The 1 L and the 5 L of one product are two different things to have
        // been given, so the size is part of the key.
        const key = offerId(it.product, it.variant);
        const seen = byProduct.get(key);
        // First time through is the most recent, so later ones only count.
        if (seen) seen.times += 1;
        else
          byProduct.set(key, {
            name: it.name,
            unit: it.unit,
            imageUrl: it.imageUrl,
            qty: it.qty,
            at: sale.soldAt,
            times: 1,
          });
      }
    }
    return [...byProduct.entries()].map(([id, v]) => ({ id, ...v }));
  }, [past]);

  const inCart = offers.filter((o) => cart[o._id]);
  const itemCount = inCart.reduce((s, p) => s + cart[p._id].qty, 0);
  /**
   * What the basket comes to once every per-product discount is off, and then
   * what is left after the discount on the basket as a whole.
   *
   * The overall one is taken LAST, so a percentage means a percentage of what
   * is actually still owed. Applying it first would make the same "10% off"
   * quietly worth more here than it is on a product, and the two discounts
   * would compound differently depending on which was typed first. The server
   * recomputes in exactly this order.
   */
  const subtotal = inCart.reduce((s, p) => s + lineMath(cart[p._id]).net, 0);
  /** The part of the subtotal from products that carry GST. */
  const taxedSubtotal = inCart
    .filter((p) => p.gst)
    .reduce((s, p) => s + lineMath(cart[p._id]).net, 0);
  const saleOff = useMemo(() => {
    const round = (n: number) => Math.round(n * 100) / 100;
    const entered = Math.max(0, Number(saleDiscount) || 0);
    return Math.min(
      subtotal,
      round(saleDiscountType === 'pct' ? (subtotal * Math.min(entered, 100)) / 100 : entered)
    );
  }, [subtotal, saleDiscount, saleDiscountType]);
  /**
   * Courier, packaging, whatever else was charged on top of the products. Goes
   * on AFTER the discount, so "10% off" is 10% off the products and never
   * quietly shaves the delivery fee. The server adds it in the same place.
   */
  const charges = Math.max(0, Math.round((Number(otherCharges) || 0) * 100) / 100);
  /** The products alone, after the discount. */
  const goods = Math.round((subtotal - saleOff) * 100) / 100;
  /**
   * The GST products' share of `goods` — the 5% side of the bill. The basket
   * discount comes off the taxed and untaxed products in proportion to what
   * each was worth, the same way the server's bill splits it.
   */
  const taxedGoods =
    subtotal > 0 ? Math.round(((goods * taxedSubtotal) / subtotal) * 100) / 100 : 0;
  const total = Math.round((goods + charges) * 100) / 100;
  /**
   * The bill stated the way a GST invoice states it: every line ex-tax, the tax
   * added once at the bottom, and the last figure still the price agreed out
   * loud.
   *
   * `saleOffEx` is derived as the GAP between the two taxable figures rather
   * than by dividing the discount by 1.05 on its own. Both routes give the same
   * answer to the paisa in almost every case, but only this one guarantees that
   * Subtotal − Discount lands exactly on Taxable Value, with no rounding crumb
   * left visible on the screen.
   */
  const subtotalEx = useMemo(
    () => Math.round((gstSplit(taxedSubtotal).taxable + subtotal - taxedSubtotal) * 100) / 100,
    [subtotal, taxedSubtotal]
  );

  /**
   * The price on a product is what the farmer pays, tax included — it is the
   * figure agreed out loud on the farm, and it must not move because a tax
   * line was added underneath it.
   *
   * So the split works backwards out of that: the taxable value is the price
   * with GST taken off, and CGST and SGST are 2.5% of THAT each. Charging 2.5%
   * of the inclusive price instead would collect slightly too much and leave
   * the total no longer matching what was quoted.
   *
   *   taxable = total / 1.05      CGST = SGST = taxable x 2.5%
   *   taxable + CGST + SGST = total, to the paisa
   */
  const tax = useMemo(() => gstSplit(taxedGoods), [taxedGoods]);
  /** The products net of tax: the GST ones worked back, the rest as they are. */
  const goodsTaxable = Math.round((tax.taxable + goods - taxedGoods) * 100) / 100;
  const saleOffEx = Math.round((subtotalEx - goodsTaxable) * 100) / 100;
  /**
   * The courier's own split, at 18%. The figure typed is what is charged, tax
   * included, exactly as a product price is — and its ex-tax value is worked
   * back out the same way, only at the courier's rate.
   */
  const chargesTax = useMemo(() => gstSplit(charges, CHARGES_GST_RATE), [charges]);
  const chargesEx = chargesTax.taxable;
  /** Everything the tax was charged on, both rates together. */
  const taxableAll = Math.round((goodsTaxable + chargesEx) * 100) / 100;
  const gstAll =
    Math.round((tax.cgst + tax.sgst + chargesTax.cgst + chargesTax.sgst) * 100) / 100;

  const add = (o: Offer) => {
    const have = inHand(o);
    if (have !== null && have <= 0) {
      setError(`${o.name}${o.variantId ? ` ${o.unit}` : ''} is not in your stock. Ask the stock in-charge for more.`);
      return;
    }
    setError(null);
    addLine(o);
  };

  const addLine = (o: Offer) =>
    setCart((c) => ({
      ...c,
      [o._id]: {
        qty: 1,
        price: String(o.price ?? 0),
        landingRate: '',
        discount: '',
        discountType: 'rs',
        before: null,
      },
    }));

  const setQty = (p: Offer, qty: number) => {
    const have = inHand(p);
    if (have !== null && qty > have) {
      setError(`You have only ${have} of ${p.name}${p.variantId ? ` ${p.unit}` : ''} in hand.`);
      return;
    }
    setQtyLine(p, qty);
  };

  const setQtyLine = (p: Offer, qty: number) =>
    setCart((c) => {
      if (qty <= 0) {
        const { [p._id]: _drop, ...rest } = c;
        return rest;
      }
      return { ...c, [p._id]: { ...c[p._id], qty } };
    });

  // Amounts: digits and one decimal point, two places at most. A percent
  // discount can never need more than three whole digits.
  const setDiscount = (id: string, discount: string) =>
    setCart((c) => ({
      ...c,
      [id]: { ...c[id], discount: asDecimal(discount, { int: c[id]?.discountType === 'pct' ? 3 : 7, dp: 2 }) },
    }));

  const setLandingRate = (id: string, landingRate: string) =>
    setCart((c) => ({ ...c, [id]: { ...c[id], landingRate: asDecimal(landingRate, { int: 7, dp: 2 }) } }));

  /**
   * Switching between rupees and percent keeps the number typed. Clearing it
   * would be safer arithmetically but reads as the app throwing the entry away,
   * and the figure is re-checked against the line either way.
   */
  const setDiscountType = (id: string, discountType: DiscountType) =>
    setCart((c) => ({ ...c, [id]: { ...c[id], discountType } }));

  /**
   * Store the camera's own URI and show it immediately. Resizing happens at
   * upload time instead: putting the manipulator in the display path meant the
   * preview depended on it succeeding, and a slow or failed convert showed the
   * agronomist an empty slot with no way to tell whether the shot was taken.
   */
  const handleCapture = (uri: string) => {
    if (!cameraFor) return;
    const productId = cameraFor;
    setCart((c) => (c[productId] ? { ...c, [productId]: { ...c[productId], before: uri } } : c));
    setCameraFor(null);
  };

  /**
   * Products still without their before-shot.
   *
   * Required for a farmer, where the photo is the proof the product reached a
   * particular field. Optional for an FPO: it buys in bulk for its members and
   * there is no one crop to point a camera at, so demanding a photo would only
   * teach agents to photograph the floor.
   */
  const missingPhotos = toFpo || backdating ? [] : inCart.filter((p) => !cart[p._id].before);

  const save = async () => {
    if (!user || !buyerId) return;
    // The two single fields on the confirm step: shown in red under each.
    const fieldsOk = checkFields({
      paymentMethod: paymentMethod ? null : 'Choose how the buyer paid: Cash or UPI.',
      // Asked for, never assumed. Defaulting to today would quietly file the
      // backlog on the day it was typed, which is the very thing this is for.
      soldAt: backdating && !soldAt ? 'Pick the day this sale happened.' : null,
    });
    if (inCart.length === 0) {
      setError('Add at least one product.');
      return;
    }
    if (inCart.some((p) => Number(cart[p._id].price) < 0 || Number.isNaN(Number(cart[p._id].price)))) {
      setError('Check the prices — they must be numbers and cannot be negative.');
      return;
    }
    if (!fieldsOk || !paymentMethod) {
      setError('Fix the fields marked in red.');
      return;
    }
    if (missingPhotos.length) {
      setError(
        `Take a before photo for ${missingPhotos
          .map((p) => (p.variantId ? `${p.name} ${p.unit}` : p.name))
          .join(', ')}.`
      );
      return;
    }
    setSaving(true);
    setError(null);
    try {
      // Shrink here rather than at capture time: a dozen full-resolution frames
      // would make this upload enormous, but the preview must never wait on it.
      const items = await Promise.all(
        inCart.map(async (p, i) => {
          const line = cart[p._id];
          /**
           * The photo is attached only when there is one.
           *
           * A line with no shot used to still build `{ uri: null }`, and React
           * Native's FormData fails at the network layer on a file with no URI
           * — which surfaces as "Network request failed" with no clue that a
           * photo was the cause. Farmer sales always had one, so this only
           * appeared once FPO sales made the photo optional.
           */
          const before = line.before
            ? { uri: await shrink(line.before), name: `before_${i}.jpg`, type: 'image/jpeg' }
            : undefined;
          return {
            productId: p.productId,
            variantId: p.variantId,
            qty: line.qty,
            // The server honours this as an override of the catalog price,
            // which is exactly what the farmer/FPO rate is.
            unitPrice: rateOf(line),
            // The server's rupee discount is the total off the LINE, and so is
            // every sale already stored, the dashboard and the printed bill.
            // Only this screen thinks per unit, so the multiplication happens
            // here, once, on the way out.
            discount: lineDiscountTotal(line),
            discountType: line.discountType,
            ...(before ? { beforePhoto: before } : {}),
          };
        })
      );
      const saved = await api.createProductSale({
        agronomistId: user._id,
        // One buyer, never both — the server rejects a request carrying two.
        ...(toFpo ? { fpoId } : { farmerId }),
        // An FPO has no Crop records to link to, only the crop it was for by
        // name.
        cropId: toFpo ? null : cropId,
        cropName: toFpo ? (cropName ?? undefined) : undefined,
        items,
        discount: Math.max(0, Number(saleDiscount) || 0),
        discountType: saleDiscountType,
        otherCharges: charges,
        latitude: coords?.lat ?? null,
        longitude: coords?.lng ?? null,
        notes: notes.trim(),
        paymentMethod,
        // A full instant at local midday, not a bare date: read as UTC it
        // would still land on the right day in IST, where a bare midnight
        // would not.
        soldAt: soldAt ? atMidday(soldAt).toISOString() : undefined,
      });
      posthog?.capture('product_sold_on_field', {
        crop: crop?.name ?? '',
        product_count: inCart.length,
        item_count: itemCount,
        total,
        has_location: !!coords,
      });
      // Offered here because this is the moment the farmer is still standing
      // there — the bill is also on their page afterwards, but handing it over
      // now is what it is for.
      // Bill, then leave - from here or after the payment proof.
      const finish = () =>
        Alert.alert('Sale recorded ✓', `${inCart.length} product(s) · ${money(total)}`, [
          {
            text: 'Download bill',
            onPress: () => {
              Linking.openURL(api.saleInvoicePdfUrl(saved._id)).catch(() => {});
              router.back();
            },
          },
          { text: 'Done', onPress: () => router.back() },
        ]);
      // Proof of payment (a UPI screenshot, a receipt) is asked for while the
      // buyer is still there; skipping it is fine, it can be added later from
      // Products Given.
      Alert.alert('Sale recorded ✓', `${inCart.length} product(s) · ${money(total)}\nAdd the payment proof now?`, [
        { text: 'Add payment proof', onPress: () => proof.add(saved._id, () => finish(), () => finish()) },
        {
          text: 'Download bill',
          onPress: () => {
            Linking.openURL(api.saleInvoicePdfUrl(saved._id)).catch(() => {});
            router.back();
          },
        },
        { text: 'Done', onPress: () => router.back() },
      ]);
    } catch (e: any) {
      setError(e?.message || 'Could not record the sale.');
    } finally {
      setSaving(false);
    }
  };

  // A render helper (not a component) so state updates don't remount it.
  const photoSlot = (productId: string, uri: string | null) => (
    <View style={{ flex: 1 }}>
      <ThemedText type="small" themeColor="textSecondary" style={{ marginBottom: Spacing.one }}>
        Before photo{toFpo ? ' (optional)' : ''}
      </ThemedText>
      {uri ? (
        <Pressable onPress={() => setCameraFor(productId)}>
          {/* The image sizes itself — no fixed-height parent with overflow:hidden,
              which was clipping away everything inside it. */}
          <RNImage source={{ uri }} style={styles.photo} resizeMode="cover" />
          <View style={styles.retake}>
            <Ionicons name="camera-reverse" size={14} color="#fff" />
            <ThemedText type="small" style={{ color: '#fff', fontWeight: '700' }}>
              Retake
            </ThemedText>
          </View>
        </Pressable>
      ) : (
        <Pressable onPress={() => setCameraFor(productId)} style={[styles.photoBtn, { borderColor: GREEN }]}>
          <Ionicons name="camera-outline" size={22} color={GREEN} />
          <ThemedText type="small" style={{ color: GREEN, fontWeight: '700' }}>
            Add before photo
          </ThemedText>
        </Pressable>
      )}
    </View>
  );

  const inputStyle = [styles.input, { color: theme.text, backgroundColor: theme.backgroundElement }];

  /**
   * The day an old sale happened, asked for on both steps.
   *
   * Rendered twice on purpose: it is the one thing about this record that is
   * not obvious from the screen, and an agent who scrolls past it while
   * picking products should meet it again before saving.
   */
  const { errors: fieldErrors, check: checkFields, clear: clearField } =
    useFieldErrors<'paymentMethod' | 'soldAt'>();

  const dateRow = backdating ? (
    <View style={{ gap: Spacing.two }}>
      <Pressable
        onPress={() => setDatePicker(true)}
        style={[
          styles.dateRow,
          {
            backgroundColor: theme.backgroundElement,
            borderColor: soldAt ? GREEN : Brand.accent,
          },
        ]}>
        <Ionicons name="calendar-outline" size={18} color={soldAt ? GREEN : Brand.accent} />
        <View style={{ flex: 1 }}>
          <ThemedText type="small" themeColor="textSecondary">
            Date of this sale
          </ThemedText>
          <ThemedText type="smallBold" style={{ color: soldAt ? theme.text : Brand.accent }}>
            {soldAt ? dayLabel(soldAt) : 'Tap to pick the day'}
          </ThemedText>
        </View>
        <Ionicons name="chevron-forward" size={18} color={theme.textSecondary} />
      </Pressable>
      <FieldError message={fieldErrors.soldAt} />

      {datePicker && (
        <DateTimePicker
          value={soldAt ?? new Date()}
          mode="date"
          // Nothing ahead of today, and nothing beyond a real backlog. The
          // server enforces both again; this only saves the trip.
          maximumDate={new Date()}
          minimumDate={new Date(Date.now() - 730 * 24 * 60 * 60 * 1000)}
          onChange={(event, selected) => {
            if (Platform.OS !== 'ios') setDatePicker(false);
            if (event.type === 'set' && selected) {
              setSoldAt(selected);
              clearField('soldAt');
            }
          }}
        />
      )}
      {Platform.OS === 'ios' && datePicker && (
        <Pressable onPress={() => setDatePicker(false)} style={{ alignSelf: 'flex-end' }}>
          <ThemedText type="linkPrimary">Done</ThemedText>
        </Pressable>
      )}
    </View>
  ) : null;

  return (
    <View style={[styles.container, { backgroundColor: screenBg }]}>
      <SafeAreaView style={{ flex: 1 }} edges={['top']}>
        <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <ScreenHeader
            onBack={() => (step === 'confirm' ? setStep('pick') : router.back())}
            title={backdating
                ? step === 'pick'
                  ? 'Add old sale'
                  : 'Confirm old sale'
                : step === 'pick'
                  ? 'Give product'
                  : 'Confirm sale'}
          />

          {loading ? (
            <ActivityIndicator style={{ marginTop: Spacing.six }} color={theme.text} />
          ) : step === 'pick' ? (
            <>
              <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
                <ThemedText type="small" themeColor="textSecondary">
                  {backdating ? 'Recording an old sale to ' : 'Selling to '}
                  {buyerName}
                  {toFpo ? ' (FPO)' : ''}
                </ThemedText>

                {dateRow}

                {/* An FPO's crops are names it deals in, not Crop records, so
                    they are chosen the same way but stored as text. */}
                {toFpo && fpoCropNames.length > 0 ? (
                  <View style={styles.chipWrap}>
                    {fpoCropNames.map((c) => {
                      const on = cropName === c;
                      return (
                        <Pressable
                          key={c}
                          onPress={() => setCropName(on ? null : c)}
                          style={[
                            styles.chip,
                            { backgroundColor: on ? GREEN : theme.backgroundElement },
                          ]}>
                          <ThemedText
                            type="small"
                            style={{ color: on ? '#fff' : theme.text, fontWeight: '600' }}>
                            {c}
                          </ThemedText>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}

                {/* Which crop it is for — decides which products are offered. */}
                {crops.length > 0 && (
                  <View style={styles.chipWrap}>
                    {crops.map((c) => {
                      const on = cropId === c._id;
                      return (
                        <Pressable
                          key={c._id}
                          onPress={() => setCropId(on ? null : c._id)}
                          style={[styles.chip, { backgroundColor: on ? GREEN : theme.backgroundElement }]}>
                          <ThemedText type="small" style={{ color: on ? '#fff' : theme.text, fontWeight: '600' }}>
                            {c.name}
                            {c.area != null ? ` · ${c.area} ac` : ''}
                          </ThemedText>
                        </Pressable>
                      );
                    })}
                  </View>
                )}

                {/* What he already has. Shown before the catalogue on purpose:
                    the question "has he had this already" comes before the
                    question "what shall I give him". */}
                {givenBefore.length > 0 && (
                  <View style={{ marginTop: Spacing.four }}>
                    <ThemedText type="small" themeColor="textSecondary" style={{ fontWeight: '700' }}>
                      Given before
                    </ThemedText>
                    <ScrollView
                      horizontal
                      showsHorizontalScrollIndicator={false}
                      style={{ marginTop: Spacing.two }}>
                      <View style={{ flexDirection: 'row', gap: Spacing.two }}>
                        {givenBefore.map((g) => (
                          <View
                            key={g.id}
                            style={[styles.pastCard, { backgroundColor: theme.backgroundElement }]}>
                            <View style={styles.pastTop}>
                              <View style={[styles.pastImg, { backgroundColor: theme.background }]}>
                                {g.imageUrl ? (
                                  <TappablePhoto
                                    uri={g.imageUrl}
                                    caption={g.name}
                                    style={styles.pastImgInner}
                                    contentFit="contain"
                                  />
                                ) : (
                                  <Ionicons name="cube-outline" size={16} color={theme.textSecondary} />
                                )}
                              </View>
                              {/* Four times means something the one-off count cannot say. */}
                              {g.times > 1 && (
                                <View style={styles.pastTimes}>
                                  <ThemedText type="small" style={styles.pastTimesText}>
                                    ×{g.times}
                                  </ThemedText>
                                </View>
                              )}
                            </View>
                            <ThemedText type="small" numberOfLines={2} style={styles.pastName}>
                              {g.name}
                            </ThemedText>
                            <ThemedText type="small" themeColor="textSecondary" style={styles.pastMeta}>
                              {g.qty}
                              {g.unit ? ` ${g.unit}` : ''} · {since(g.at)}
                            </ThemedText>
                          </View>
                        ))}
                      </View>
                    </ScrollView>
                  </View>
                )}

                <View style={[styles.search, { backgroundColor: theme.backgroundElement }]}>
                  <Ionicons name="search" size={18} color={theme.textSecondary} />
                  <TextInput
                    value={query}
                    onChangeText={setQuery}
                    placeholder="Search products"
                    placeholderTextColor={theme.textSecondary}
                    style={[styles.searchInput, { color: theme.text }]}
                  />
                  {query ? (
                    <Pressable onPress={() => setQuery('')} hitSlop={8}>
                      <Ionicons name="close-circle" size={18} color={theme.textSecondary} />
                    </Pressable>
                  ) : null}
                </View>

                {shown.length === 0 ? (
                  <ThemedText type="small" themeColor="textSecondary" style={{ marginTop: Spacing.four }}>
                    {query
                      ? `No products match “${query}”.`
                      : stockHeld
                        ? 'No stock in your hand for this crop. Ask the stock in-charge to allocate products to you.'
                        : 'No products available for this crop.'}
                  </ThemedText>
                ) : (
                  <View style={styles.grid}>
                    {shown.map((p) => {
                      /**
                       * One card per product, laid out the way the grocery
                       * apps the agents already use lay theirs out: ADD sits
                       * on the picture, the price comes first under it as a
                       * badge, then the name, then the sizes.
                       *
                       * A product in one size adds straight from the card and
                       * the button becomes its stepper. A product in several
                       * says "3 options" on the button and opens the sheet,
                       * where every size has its own ADD — the card never
                       * guesses which size was meant.
                       */
                      const rows = sellable.filter((o) => o.productId === p._id);
                      const single = rows[0];
                      if (!single) return null;
                      const multi = rows.length > 1;
                      const held = rows.filter((o) => cart[o._id]);
                      const heldQty = held.reduce((s, o) => s + cart[o._id].qty, 0);
                      const cheapest = Math.min(...rows.map((o) => o.price ?? 0));
                      // The one size in the basket, when exactly one is: it
                      // can be stepped from the card. Two or more cannot, so
                      // the button goes back to the sheet.
                      const sole = held.length === 1 ? held[0] : null;
                      return (
                        <View
                          key={p._id}
                          style={[styles.card, { width: cardW, backgroundColor: theme.backgroundElement }]}>
                          <Pressable onPress={() => setDetailFor(p)} style={({ pressed }) => pressed && { opacity: 0.85 }}>
                            {/* `contain` on a plain well, not `cover`: a bag
                                or a bottle shot square on loses its label to a
                                crop, and the label is what is being chosen. */}
                            <View style={[styles.cardImgWrap, { backgroundColor: theme.background }]}>
                              {p.imageUrl ? (
                                <Image source={{ uri: p.imageUrl }} style={styles.cardImg} contentFit="contain" />
                              ) : (
                                <Ionicons name="cube-outline" size={30} color={GREEN} />
                              )}
                              <View style={styles.overlay}>
                                {heldQty === 0 ? (
                                  <Pressable
                                    onPress={() => (multi ? setDetailFor(p) : add(single))}
                                    style={({ pressed }) => [styles.addBtn, pressed && { opacity: 0.85 }]}>
                                    <ThemedText type="small" style={styles.addText}>
                                      ADD
                                    </ThemedText>
                                    {multi ? (
                                      <ThemedText style={styles.addSub}>{rows.length} options</ThemedText>
                                    ) : null}
                                  </Pressable>
                                ) : sole ? (
                                  <View style={styles.stepWrap}>
                                    <View style={styles.stepper}>
                                      <Pressable onPress={() => setQty(sole, cart[sole._id].qty - 1)} hitSlop={6} style={styles.stepBtn}>
                                        <Ionicons name="remove" size={16} color="#fff" />
                                      </Pressable>
                                      <ThemedText type="smallBold" style={styles.stepCount}>
                                        {cart[sole._id].qty}
                                      </ThemedText>
                                      <Pressable onPress={() => setQty(sole, cart[sole._id].qty + 1)} hitSlop={6} style={styles.stepBtn}>
                                        <Ionicons name="add" size={16} color="#fff" />
                                      </Pressable>
                                    </View>
                                    {/* Which size the stepper is counting —
                                        without it, on a product in three
                                        sizes, "2" says nothing. */}
                                    {multi ? (
                                      <View style={styles.stepSize}>
                                        <ThemedText style={styles.stepSizeText}>{sole.unit}</ThemedText>
                                      </View>
                                    ) : null}
                                  </View>
                                ) : (
                                  <Pressable
                                    onPress={() => setDetailFor(p)}
                                    style={({ pressed }) => [styles.heldBtn, pressed && { opacity: 0.85 }]}>
                                    <ThemedText type="small" style={styles.heldText}>
                                      {heldQty} added
                                    </ThemedText>
                                    <ThemedText style={[styles.addSub, { color: '#fff' }]}>
                                      {held.length} sizes · edit
                                    </ThemedText>
                                  </Pressable>
                                )}
                              </View>
                            </View>
                          </Pressable>

                          <View style={styles.priceRow}>
                            <View style={styles.pricePill}>
                              <ThemedText style={styles.pricePillText}>{money(cheapest)}</ThemedText>
                            </View>
                            {multi ? (
                              <ThemedText type="small" themeColor="textSecondary" style={styles.onwards}>
                                onwards
                              </ThemedText>
                            ) : null}
                          </View>
                          <Pressable onPress={() => setDetailFor(p)}>
                            <ThemedText type="smallBold" numberOfLines={2} style={styles.cardName}>
                              {p.name}
                            </ThemedText>
                            {/* The sizes on offer, or the unit of the one size. */}
                            <ThemedText type="small" themeColor="textSecondary" numberOfLines={1} style={styles.cardMeta}>
                              {multi ? rows.map((o) => o.unit).join(' · ') : single.unit || ' '}
                            </ThemedText>
                            {/* What they hold, from the stock the office gave them. */}
                            {stockHeld ? (
                              <InHandTag qty={rows.reduce((n, o) => n + Math.max(inHand(o) ?? 0, 0), 0)} />
                            ) : null}
                          </Pressable>
                        </View>
                      );
                    })}
                  </View>
                )}
              </ScrollView>

              {/* The options sheet: the product, then every size as its own
                  row with its price and its own ADD. Opened by the card's ADD
                  on a product with sizes, and by the picture or name on any
                  product — it is also where the full description lives. */}
              <Modal
                visible={!!detailFor}
                transparent
                animationType="slide"
                onRequestClose={() => setDetailFor(null)}>
                <Pressable style={styles.backdrop} onPress={() => setDetailFor(null)}>
                  {/* Swallows taps meant for the sheet so they do not reach the
                      backdrop and close it. */}
                  <Pressable onPress={() => {}}>
                    <View style={[styles.sheet, { backgroundColor: theme.background }]}>
                      <View style={styles.sheetHandle} />
                      {detailFor
                        ? (() => {
                            const p = detailFor;
                            const rows = sellable.filter((o) => o.productId === p._id);
                            const heldQty = rows.reduce((s, o) => s + (cart[o._id]?.qty ?? 0), 0);
                            return (
                              <>
                                <View style={styles.sheetHead}>
                                  <View style={[styles.sheetThumb, { backgroundColor: theme.backgroundElement }]}>
                                    {p.imageUrl ? (
                                      <TappablePhoto uri={p.imageUrl} caption={p.name} style={styles.fillImg} contentFit="contain" />
                                    ) : (
                                      <Ionicons name="cube-outline" size={28} color={GREEN} />
                                    )}
                                  </View>
                                  <View style={{ flex: 1, minWidth: 0 }}>
                                    <ThemedText type="subtitle">{p.name}</ThemedText>
                                    {p.description ? (
                                      <ThemedText type="small" themeColor="textSecondary" numberOfLines={3}>
                                        {p.description}
                                      </ThemedText>
                                    ) : null}
                                    {p.crops && p.crops.length > 0 ? (
                                      <View style={styles.forRow}>
                                        {p.crops.map((c) => (
                                          <View key={c} style={styles.forChip}>
                                            <ThemedText type="small" style={styles.forChipText}>
                                              {c}
                                            </ThemedText>
                                          </View>
                                        ))}
                                      </View>
                                    ) : null}
                                  </View>
                                  <Pressable onPress={() => setDetailFor(null)} hitSlop={10} style={styles.sheetClose}>
                                    <Ionicons name="close" size={18} color={theme.text} />
                                  </Pressable>
                                </View>

                                <ThemedText type="smallBold" style={{ marginTop: Spacing.four, marginBottom: Spacing.two }}>
                                  {rows.length > 1 ? `Choose size · ${rows.length} options` : 'Price'}
                                </ThemedText>
                                <ScrollView style={{ maxHeight: height * 0.5 }} showsVerticalScrollIndicator={false}>
                                  {rows.map((o) => {
                                    const line = cart[o._id];
                                    return (
                                      <View
                                        key={o._id}
                                        style={[
                                          styles.optionRow,
                                          {
                                            borderColor: line ? GREEN : theme.backgroundElement,
                                            backgroundColor: line ? Brand.primarySurface : theme.background,
                                          },
                                        ]}>
                                        <View style={[styles.optionImg, { backgroundColor: theme.backgroundElement }]}>
                                          {p.imageUrl ? (
                                            <Image source={{ uri: p.imageUrl }} style={styles.fillImg} contentFit="contain" />
                                          ) : (
                                            <Ionicons name="cube-outline" size={20} color={GREEN} />
                                          )}
                                        </View>
                                        <View style={{ flex: 1, minWidth: 0 }}>
                                          <ThemedText type="smallBold">
                                            {o.unit || (rows.length > 1 ? 'Standard' : '1 pack')}
                                          </ThemedText>
                                          <ThemedText style={styles.optionPrice}>{money(o.price)}</ThemedText>
                                          {stockHeld ? <InHandTag qty={Math.max(inHand(o) ?? 0, 0)} /> : null}
                                          {line ? (
                                            <ThemedText type="small" style={{ color: GREEN, fontWeight: '700' }}>
                                              {line.qty} added · {money(line.qty * o.price)}
                                            </ThemedText>
                                          ) : null}
                                        </View>
                                        {line ? (
                                          <View style={styles.stepper}>
                                            <Pressable onPress={() => setQty(o, line.qty - 1)} hitSlop={6} style={styles.stepBtn}>
                                              <Ionicons name="remove" size={16} color="#fff" />
                                            </Pressable>
                                            <ThemedText type="smallBold" style={styles.stepCount}>
                                              {line.qty}
                                            </ThemedText>
                                            <Pressable onPress={() => setQty(o, line.qty + 1)} hitSlop={6} style={styles.stepBtn}>
                                              <Ionicons name="add" size={16} color="#fff" />
                                            </Pressable>
                                          </View>
                                        ) : (
                                          <Pressable
                                            onPress={() => add(o)}
                                            style={({ pressed }) => [styles.addBtn, pressed && { opacity: 0.85 }]}>
                                            <ThemedText type="small" style={styles.addText}>
                                              ADD
                                            </ThemedText>
                                          </Pressable>
                                        )}
                                      </View>
                                    );
                                  })}
                                </ScrollView>
                                <Pressable
                                  onPress={() => setDetailFor(null)}
                                  style={({ pressed }) => [styles.sheetDone, pressed && { opacity: 0.85 }]}>
                                  <ThemedText type="smallBold" style={{ color: '#fff' }}>
                                    {heldQty > 0 ? `Done · ${heldQty} added` : 'Close'}
                                  </ThemedText>
                                </Pressable>
                              </>
                            );
                          })()
                        : null}
                    </View>
                  </Pressable>
                </Pressable>
              </Modal>

              {/* Sticky basket bar — the way out of this step. */}
              {inCart.length > 0 && (
                <SafeAreaView edges={['bottom']} style={{ backgroundColor: GREEN }}>
                  <Pressable onPress={() => setStep('confirm')} style={styles.cartBar}>
                    <View>
                      <ThemedText type="smallBold" style={{ color: '#fff' }}>
                        {inCart.length} product{inCart.length > 1 ? 's' : ''} · {itemCount} item
                        {itemCount > 1 ? 's' : ''}
                      </ThemedText>
                      <ThemedText type="small" style={{ color: '#fff', opacity: 0.9 }}>
                        {money(total)}
                      </ThemedText>
                    </View>
                    <View style={styles.cartCta}>
                      <ThemedText type="smallBold" style={{ color: '#fff' }}>
                        Continue
                      </ThemedText>
                      <Ionicons name="arrow-forward" size={18} color="#fff" />
                    </View>
                  </Pressable>
                </SafeAreaView>
              )}
            </>
          ) : (
            <ScrollView
              ref={confirmScrollRef}
              // The keyboard draws over the screen rather than resizing it, so the
              // space it takes has to be added to the content for the last fields
              // to be reachable at all.
              contentContainerStyle={[styles.body, { paddingBottom: Spacing.six + keyboardHeight }]}
              keyboardShouldPersistTaps="handled">
              {/* One card per product: quantity, the price agreed on the field, and
                  its own before/after proof of the crop. */}
              {dateRow}

              <View style={styles.confirmHead}>
                <ThemedText type="smallBold">Basket ({inCart.length})</ThemedText>
                {backdating ? (
                  <ThemedText type="small" themeColor="textSecondary">
                    Photos not needed
                  </ThemedText>
                ) : (
                  <ThemedText
                    type="small"
                    style={{ color: missingPhotos.length ? Brand.accent : GREEN, fontWeight: '700' }}>
                    Photos {inCart.length - missingPhotos.length}/{inCart.length}
                  </ThemedText>
                )}
              </View>

              {inCart.map((p, i) => {
                const line = cart[p._id];
                const done = !!line.before;
                const math = lineMath(line);
                return (
                  <View key={p._id} style={[styles.itemCard, { borderColor: theme.backgroundElement }]}>
                    {/* Head: the numbered badge, the pack shot, and what this
                        line is. Numbering matters on an invoice — it is how a
                        farmer and an agent refer to a line out loud. */}
                    <View style={styles.itemHead}>
                      <View style={styles.itemIndex}>
                        <ThemedText style={styles.itemIndexText}>{i + 1}</ThemedText>
                      </View>
                      <View style={[styles.itemImg, { backgroundColor: theme.background }]}>
                        {p.imageUrl ? (
                          <Image
                            source={{ uri: p.imageUrl }}
                            style={styles.fillImg}
                            contentFit="contain"
                          />
                        ) : (
                          <Ionicons name="cube-outline" size={20} color={GREEN} />
                        )}
                      </View>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <ThemedText type="smallBold" numberOfLines={2}>
                          {p.name}
                        </ThemedText>
                        {/* A size is a pill, a plain unit is a caption: two
                            lines of "Nutri Boost" need the 1 L and the 5 L to
                            jump out, where "per 5 kg" only needs to be read. */}
                        {p.variantId ? (
                          <View style={styles.itemSize}>
                            <ThemedText type="small" style={styles.itemSizeText}>
                              {p.unit}
                            </ThemedText>
                          </View>
                        ) : p.unit ? (
                          <ThemedText type="small" themeColor="textSecondary" style={styles.itemUnit}>
                            {p.unit}
                          </ThemedText>
                        ) : null}
                      </View>
                      <Ionicons
                        name={done ? 'checkmark-circle' : 'alert-circle-outline'}
                        size={20}
                        color={done ? GREEN : Brand.accent}
                      />
                    </View>

                    {/* Qty, Rate, Amount — the three columns of an invoice line,
                        read left to right. Quantity keeps its stepper because
                        it is the one figure still being decided here. */}
                    <View style={styles.qrarow}>
                      <View style={styles.qraCell}>
                        <ThemedText type="small" themeColor="textSecondary" style={styles.qraLabel}>
                          Qty
                        </ThemedText>
                        <View style={styles.stepperOutline}>
                          <Pressable onPress={() => setQty(p, line.qty - 1)} hitSlop={6} style={styles.stepBtn}>
                            <Ionicons name="remove" size={15} color={GREEN} />
                          </Pressable>
                          <ThemedText type="smallBold" style={styles.stepValue}>
                            {line.qty}
                          </ThemedText>
                          <Pressable onPress={() => setQty(p, line.qty + 1)} hitSlop={6} style={styles.stepBtn}>
                            <Ionicons name="add" size={15} color={GREEN} />
                          </Pressable>
                        </View>
                      </View>
                      <View style={styles.qraCell}>
                        <ThemedText type="small" themeColor="textSecondary" style={styles.qraLabel}>
                          Rate
                        </ThemedText>
                        {/* The rate being charged. The catalog price unless a
                            landing rate was entered below, in which case that
                            wins and the list price is shown struck beneath it,
                            so the override is visible rather than silent. */}
                        <ThemedText type="smallBold" style={styles.qraValue}>
                          {money(rateOf(line))}
                        </ThemedText>
                        {Number(line.landingRate) > 0 ? (
                          <ThemedText type="small" themeColor="textSecondary" style={styles.listStruck}>
                            {money(Number(line.price) || 0)}
                          </ThemedText>
                        ) : null}
                      </View>
                      <View style={[styles.qraCell, { alignItems: 'flex-end' }]}>
                        <ThemedText type="small" themeColor="textSecondary" style={styles.qraLabel}>
                          Amount
                        </ThemedText>
                        {/* The rate is what the farmer pays, tax inside it, so
                            this column is qty x rate with the 2.5% CGST and
                            2.5% SGST taken back out — the way a GST invoice
                            states a line, with the tax added once at the
                            bottom. It therefore will NOT equal qty x rate. */}
                        <ThemedText type="smallBold" style={styles.qraValue}>
                          {money(p.gst ? gstSplit(math.gross).taxable : math.gross)}
                        </ThemedText>
                      </View>
                    </View>

                    {/* The rate agreed on the field, when it is not the catalog
                        one. Above the discount because it comes first in the
                        arithmetic: the discount is taken off THIS rate. Blank
                        means the catalog price stands, so nothing changes for
                        the ordinary sale. */}
                    <View style={styles.discPanel}>
                      <View style={styles.discHead}>
                        <Ionicons name="trending-down" size={14} color={GREEN} />
                        <ThemedText type="smallBold" style={[styles.discTitle, { color: GREEN }]}>
                          Farmer/FPO Rate
                        </ThemedText>
                      </View>
                      <View style={styles.discFields}>
                        <View style={[styles.discField, { backgroundColor: theme.background }]}>
                          <ThemedText type="small" themeColor="textSecondary" style={styles.discFieldLabel}>
                            Farmer/FPO rate (₹)
                          </ThemedText>
                          <TextInput
                            value={line.landingRate}
                            onChangeText={(v) => setLandingRate(p._id, v)}
                            keyboardType="decimal-pad"
                            placeholder={String(Number(line.price) || 0)}
                            placeholderTextColor={theme.textSecondary}
                            style={[styles.discFieldInput, { color: theme.text }]}
                          />
                        </View>
                        <View style={[styles.discField, { backgroundColor: theme.background }]}>
                          <ThemedText type="small" themeColor="textSecondary" style={styles.discFieldLabel}>
                            Rate Applied
                          </ThemedText>
                          <ThemedText style={[styles.discFieldValue, { color: GREEN }]}>
                            {money(rateOf(line))}
                          </ThemedText>
                        </View>
                      </View>
                    </View>

                    {/* Line discount, in its own tinted panel the way the
                        invoice lays it out: the toggle picks how it is entered,
                        the left box takes the figure, and the right box shows
                        what it works out to. */}
                    <View style={styles.discPanel}>
                      <View style={styles.discHead}>
                        <Ionicons name="pricetag" size={14} color={Brand.danger} />
                        <ThemedText type="smallBold" style={styles.discTitle}>
                          Line Discount
                        </ThemedText>
                        <View style={styles.discToggle}>
                          {(['pct', 'rs'] as DiscountType[]).map((t) => {
                            const on = line.discountType === t;
                            return (
                              <Pressable
                                key={t}
                                onPress={() => setDiscountType(p._id, t)}
                                hitSlop={6}
                                style={({ pressed }) => [
                                  styles.discToggleBtn,
                                  on && { backgroundColor: GREEN },
                                  pressed && { opacity: 0.8 },
                                ]}>
                                <ThemedText
                                  style={[
                                    styles.discToggleText,
                                    { color: on ? '#fff' : theme.textSecondary },
                                  ]}>
                                  {t === 'pct' ? '%' : '₹'}
                                </ThemedText>
                              </Pressable>
                            );
                          })}
                        </View>
                      </View>

                      <View style={styles.discFields}>
                        <View style={[styles.discField, { backgroundColor: theme.background }]}>
                          <ThemedText type="small" themeColor="textSecondary" style={styles.discFieldLabel}>
                            {line.discountType === 'pct' ? 'Discount (%)' : 'Discount per unit (₹)'}
                          </ThemedText>
                          <TextInput
                            value={line.discount}
                            onChangeText={(v) => setDiscount(p._id, v)}
                            keyboardType="decimal-pad"
                            placeholder="0"
                            placeholderTextColor={theme.textSecondary}
                            style={[styles.discFieldInput, { color: theme.text }]}
                          />
                        </View>
                        {/* Shown, not typed. One figure is the agreement and
                            the other is its consequence — letting both be
                            edited would need a rule for which wins, and this
                            screen has no reason to invent one. */}
                        <View style={[styles.discField, { backgroundColor: theme.background }]}>
                          <ThemedText type="small" themeColor="textSecondary" style={styles.discFieldLabel}>
                            Discount Amount
                          </ThemedText>
                          <ThemedText style={styles.discFieldValue}>{money(math.off)}</ThemedText>
                        </View>
                      </View>

                      {math.off > 0 ? (
                        <ThemedText style={styles.discOff}>− {money(math.off)}</ThemedText>
                      ) : null}
                    </View>

                    {/* What this line comes to once its discount is off. */}
                    <View style={styles.netBand}>
                      <ThemedText type="smallBold" style={styles.netLabel}>
                        Net Amount
                      </ThemedText>
                      <ThemedText type="smallBold" style={styles.netValue}>
                        {money(p.gst ? gstSplit(math.net).taxable : math.net)}
                      </ThemedText>
                    </View>

                    {/* The proof photo stays on the line it belongs to. The
                        invoice this is modelled on has no such thing, but a
                        sale here is not recorded until the crop is
                        photographed — dropping it would remove the one part of
                        this screen that is evidence rather than arithmetic. */}
                    <View style={styles.photoRow}>{photoSlot(p._id, line.before)}</View>
                  </View>
                );
              })}

              {/* Straight after the last product, before the bill starts.
                  Adding to the basket is part of building the list of items;
                  by the time the eye reaches the totals, the basket is settled
                  and this was only something to scroll past. */}
              <Pressable
                onPress={() => setStep('pick')}
                style={({ pressed }) => [styles.addMoreBtn, pressed && { opacity: 0.85 }]}>
                <Ionicons name="add-circle-outline" size={18} color={GREEN} />
                <ThemedText type="smallBold" style={{ color: GREEN }}>
                  Add more products
                </ThemedText>
              </Pressable>

              {/* The bill, laid out the way an invoice reads: what the items
                  come to, what came off, what is taxable, the tax itself, and
                  the one figure the farmer actually pays. */}
              <View style={[styles.billCard, { borderColor: theme.backgroundElement }]}>
                {/* Courier, packaging, anything else on top of the products.
                    Same two-field shape as the discount panel below: what was
                    typed on the left, what it is worth ex-GST on the right, so
                    the column of ex-tax figures still adds up to Taxable Value. */}
                <View style={styles.discPanel}>
                  <View style={styles.discHead}>
                    <Ionicons name="cube-outline" size={14} color={GREEN} />
                    <ThemedText type="smallBold" style={[styles.discTitle, { color: GREEN }]}>
                      Courier / Other Charges
                    </ThemedText>
                  </View>
                  <View style={styles.discFields}>
                    <View style={[styles.discField, { backgroundColor: theme.background }]}>
                      <ThemedText type="small" themeColor="textSecondary" style={styles.discFieldLabel}>
                        Charges (₹)
                      </ThemedText>
                      <TextInput
                        value={otherCharges}
                        onChangeText={(v) => setOtherCharges(asDecimal(v, { int: 7, dp: 2 }))}
                        keyboardType="decimal-pad"
                        placeholder="0"
                        placeholderTextColor={theme.textSecondary}
                        style={[styles.discFieldInput, { color: theme.text }]}
                      />
                    </View>
                    <View style={[styles.discField, { backgroundColor: theme.background }]}>
                      <ThemedText type="small" themeColor="textSecondary" style={styles.discFieldLabel}>
                        Excl. 18% GST
                      </ThemedText>
                      <ThemedText style={[styles.discFieldValue, { color: GREEN }]}>
                        {chargesEx > 0 ? `+ ${money(chargesEx)}` : money(0)}
                      </ThemedText>
                    </View>
                  </View>
                </View>

                <View style={styles.billRow}>
                  <ThemedText type="small" themeColor="textSecondary">
                    Subtotal
                  </ThemedText>
                  <ThemedText type="smallBold">{money(subtotalEx)}</ThemedText>
                </View>

                {/* The discount on the basket as a whole. Last of the two, so a
                    percentage here means a percentage of what is still owed
                    rather than of the list price. */}
                <View style={styles.discPanel}>
                  <View style={styles.discHead}>
                    <Ionicons name="pricetag" size={14} color={Brand.danger} />
                    <ThemedText type="smallBold" style={styles.discTitle}>
                      Overall Discount
                    </ThemedText>
                    <View style={styles.discToggle}>
                      {(['pct', 'rs'] as DiscountType[]).map((t) => {
                        const on = saleDiscountType === t;
                        return (
                          <Pressable
                            key={t}
                            onPress={() => setSaleDiscountType(t)}
                            hitSlop={6}
                            style={({ pressed }) => [
                              styles.discToggleBtn,
                              on && { backgroundColor: GREEN },
                              pressed && { opacity: 0.8 },
                            ]}>
                            <ThemedText
                              style={[
                                styles.discToggleText,
                                { color: on ? '#fff' : theme.textSecondary },
                              ]}>
                              {t === 'pct' ? '%' : '₹'}
                            </ThemedText>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>

                  <View style={styles.discFields}>
                    <View style={[styles.discField, { backgroundColor: theme.background }]}>
                      <ThemedText type="small" themeColor="textSecondary" style={styles.discFieldLabel}>
                        {saleDiscountType === 'pct' ? 'Discount (%)' : 'Discount (₹)'}
                      </ThemedText>
                      <TextInput
                        value={saleDiscount}
                        onChangeText={(v) =>
                          setSaleDiscount(asDecimal(v, { int: saleDiscountType === 'pct' ? 3 : 7, dp: 2 }))
                        }
                        keyboardType="decimal-pad"
                        placeholder="0"
                        placeholderTextColor={theme.textSecondary}
                        style={[styles.discFieldInput, { color: theme.text }]}
                      />
                    </View>
                    <View style={[styles.discField, { backgroundColor: theme.background }]}>
                      <ThemedText type="small" themeColor="textSecondary" style={styles.discFieldLabel}>
                        Discount Amount
                      </ThemedText>
                      <ThemedText style={[styles.discFieldValue, styles.discOff]}>
                        {saleOffEx > 0 ? `− ${money(saleOffEx)}` : money(0)}
                      </ThemedText>
                    </View>
                  </View>
                </View>

                <View style={styles.billRow}>
                  <ThemedText type="smallBold">Taxable Value</ThemedText>
                  <ThemedText type="smallBold">{money(taxableAll)}</ThemedText>
                </View>

                {/* GST spelled out as a table, because that is how it appears
                    on the bill the farmer is used to being handed. */}
                <View style={[styles.gstBox, { backgroundColor: theme.background }]}>
                  <View style={styles.gstHead}>
                    <Ionicons name="document-text-outline" size={13} color={GREEN} />
                    <ThemedText type="smallBold" style={{ color: GREEN, fontSize: 12 }}>
                      GST Details
                    </ThemedText>
                  </View>
                  <View style={styles.gstRow}>
                    {['Tax Type', 'Rate', 'Taxable Value', 'Tax Amount'].map((h, i) => (
                      <ThemedText
                        key={h}
                        type="small"
                        themeColor="textSecondary"
                        style={[styles.gstCell, i > 1 && styles.gstCellRight, styles.gstHeadCell]}>
                        {h}
                      </ThemedText>
                    ))}
                  </View>
                  {/* Two groups when there is a courier fee: the products at
                      2.5% + 2.5%, the courier at 9% + 9%. Each pair shows its
                      own taxable value, since the rate applies to that alone. */}
                  {[
                    ...(taxedGoods > 0
                      ? [
                          { key: 'cgst5', type: 'CGST', rate: '2.5%', on: tax.taxable, amount: tax.cgst },
                          { key: 'sgst5', type: 'SGST', rate: '2.5%', on: tax.taxable, amount: tax.sgst },
                        ]
                      : []),
                    ...(charges > 0
                      ? [
                          { key: 'cgst18', type: 'CGST', rate: '9%', on: chargesEx, amount: chargesTax.cgst },
                          { key: 'sgst18', type: 'SGST', rate: '9%', on: chargesEx, amount: chargesTax.sgst },
                        ]
                      : []),
                  ].map((r) => (
                    <View key={r.key} style={styles.gstRow}>
                      <ThemedText type="small" style={styles.gstCell}>
                        {r.type}
                      </ThemedText>
                      <ThemedText type="small" style={styles.gstCell}>
                        {r.rate}
                      </ThemedText>
                      <ThemedText type="small" style={[styles.gstCell, styles.gstCellRight]}>
                        {money(r.on)}
                      </ThemedText>
                      <ThemedText type="small" style={[styles.gstCell, styles.gstCellRight]}>
                        {money(r.amount)}
                      </ThemedText>
                    </View>
                  ))}
                  <View style={[styles.gstRow, styles.gstTotalRow]}>
                    <ThemedText type="smallBold" style={[styles.gstCell, { flex: 3 }]}>
                      Total GST
                    </ThemedText>
                    <ThemedText type="smallBold" style={[styles.gstCell, styles.gstCellRight, { color: GREEN }]}>
                      {money(gstAll)}
                    </ThemedText>
                  </View>
                </View>

                {/* The number that was agreed out loud, last and largest. */}
                <View style={styles.payableBand}>
                  <View style={{ flex: 1 }}>
                    <ThemedText type="small" style={styles.payableLabel}>
                      Total Payable
                    </ThemedText>
                    <ThemedText style={styles.payableValue}>{money(total)}</ThemedText>
                  </View>
                  <View style={styles.payablePill}>
                    <Ionicons name="pricetags-outline" size={13} color={GREEN} />
                    <ThemedText type="small" style={styles.payablePillText}>
                      {gstAll > 0 ? 'Inclusive of GST' : 'No GST'}
                    </ThemedText>
                  </View>
                </View>
              </View>

              {/* The other half of the proof comes later, so say so plainly. */}
              <View style={[styles.followUp, { backgroundColor: Brand.accentSurface }]}>
                <Ionicons name="time-outline" size={18} color={Brand.accent} />
                <ThemedText type="small" style={{ flex: 1, color: theme.text }}>
                  After photos are due in {AFTER_PHOTO_DAYS} days. Come back to this farmer’s page to
                  add them once the product has had time to work.
                </ThemedText>
              </View>

              {/* How the buyer paid. UPI brings up the company QR to scan. */}
              <ThemedText type="small" themeColor="textSecondary" style={styles.fieldLabel}>
                Payment method
              </ThemedText>
              <View style={styles.payRow} accessibilityRole="radiogroup">
                {PAYMENT_OPTIONS.map((o) => {
                  const on = paymentMethod === o.key;
                  return (
                    <Pressable
                      key={o.key}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: on }}
                      onPress={() => {
                        setPaymentMethod(o.key);
                        clearField('paymentMethod');
                        setError(null);
                        if (o.key === 'upi') setQrOpen(true);
                      }}
                      style={[
                        styles.payOption,
                        { backgroundColor: theme.backgroundElement, borderColor: on ? GREEN : 'transparent' },
                      ]}>
                      <View style={[styles.radio, { borderColor: on ? GREEN : theme.textSecondary }]}>
                        {on && <View style={styles.radioDot} />}
                      </View>
                      <Ionicons name={o.icon} size={18} color={on ? GREEN : theme.textSecondary} />
                      <ThemedText type="smallBold" style={{ color: on ? GREEN : theme.text }}>
                        {o.label}
                      </ThemedText>
                    </Pressable>
                  );
                })}
              </View>
              <FieldError message={fieldErrors.paymentMethod} />
              {paymentMethod === 'upi' && (
                <Pressable onPress={() => setQrOpen(true)} style={styles.showQrBtn}>
                  <Ionicons name="qr-code" size={16} color={GREEN} />
                  <ThemedText type="smallBold" style={{ color: GREEN }}>
                    Show UPI QR
                  </ThemedText>
                </Pressable>
              )}

              <ThemedText type="small" themeColor="textSecondary" style={styles.fieldLabel}>
                Notes
              </ThemedText>
              <TextInput
                value={notes}
                onChangeText={(v) => setNotes(asNote(v))}
                maxLength={LIMITS.note}
                placeholder="Anything worth recording about this sale"
                placeholderTextColor={theme.textSecondary}
                multiline
                onFocus={() => setNotesFocused(true)}
                onBlur={() => setNotesFocused(false)}
                style={[...inputStyle, styles.notes]}
              />

              {error && <ThemedText type="small" style={styles.error}>{error}</ThemedText>}

              <Pressable onPress={save} disabled={saving} style={[styles.saveBtn, { opacity: saving ? 0.6 : 1 }]}>
                {saving ? (
                  <ActivityIndicator color="#fff" />
                ) : (
                  <ThemedText type="smallBold" style={{ color: '#fff' }}>
                    Record sale · {money(total)}
                  </ThemedText>
                )}
              </Pressable>

            </ScrollView>
          )}
        </KeyboardAvoidingView>
      </SafeAreaView>

      {cameraFor && <CameraCapture allowGallery onCapture={handleCapture} onClose={() => setCameraFor(null)} />}

      {/* The company UPI QR, for the buyer to scan and pay. */}
      <Modal visible={qrOpen} transparent animationType="fade" onRequestClose={() => setQrOpen(false)}>
        <Pressable style={styles.qrBackdrop} onPress={() => setQrOpen(false)}>
          <Pressable onPress={() => {}} style={[styles.qrCard, { backgroundColor: theme.background }]}>
            <View style={styles.qrHead}>
              <View style={{ flex: 1 }}>
                <ThemedText type="subtitle">Pay by UPI</ThemedText>
                <ThemedText type="small" themeColor="textSecondary">
                  Ask the buyer to scan and pay {money(total)}
                </ThemedText>
              </View>
              <Pressable
                onPress={() => setQrOpen(false)}
                hitSlop={10}
                accessibilityLabel="Close"
                style={styles.sheetClose}>
                <Ionicons name="close" size={20} color={theme.text} />
              </Pressable>
            </View>
            <Image
              source={UPI_QR}
              style={[styles.qrImage, { maxHeight: height * 0.6 }]}
              contentFit="contain"
              accessibilityLabel="OneRoot UPI QR code, Axis Bank, ONE ROOT.FARM"
            />
            <ThemedText type="small" themeColor="textSecondary" style={{ textAlign: 'center' }}>
              ONE ROOT.FARM · Axis Bank
            </ThemedText>
          </Pressable>
        </Pressable>
      </Modal>
      {proof.overlay}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  // ----- Confirm step, laid out as an invoice -----
  /** One item, as a bordered card rather than a tinted block. */
  itemCard: {
    backgroundColor: '#fff',
    borderRadius: Spacing.three,
    borderWidth: 1,
    padding: Spacing.three,
    marginBottom: Spacing.three,
    gap: Spacing.three,
  },
  itemHead: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three },
  /** The line number, so a line can be referred to out loud. */
  itemIndex: {
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: GREEN,
    alignItems: 'center',
    justifyContent: 'center',
  },
  itemIndexText: { color: '#fff', fontSize: 12, fontWeight: '800' },
  itemImg: {
    width: 46,
    height: 46,
    borderRadius: Spacing.two,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  fillImg: { width: '100%', height: '100%' },
  itemUnit: { fontSize: 11 },
  itemSize: {
    alignSelf: 'flex-start',
    marginTop: 2,
    borderRadius: Spacing.one,
    paddingHorizontal: Spacing.two,
    paddingVertical: 1,
    backgroundColor: Brand.primarySurface,
  },
  itemSizeText: { fontSize: 11, fontWeight: '800', color: GREEN },
  listStruck: { fontSize: 11, lineHeight: 14, textDecorationLine: 'line-through' },
  /** Qty / Rate / Amount — the three columns an invoice line is read in. */
  qrarow: { flexDirection: 'row', alignItems: 'flex-end', gap: Spacing.two },
  qraCell: { flex: 1, gap: 3 },
  qraLabel: { fontSize: 11 },
  qraValue: { fontSize: 15 },
  stepValue: { color: GREEN, minWidth: 24, textAlign: 'center', fontSize: 15 },
  /**
   * The confirm screen's stepper is outlined, not filled: its icons and count
   * are green, and on the filled `stepper` they were green on green — the
   * quantity was there, just invisible.
   */
  stepperOutline: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: Spacing.two,
    borderWidth: 1.5,
    borderColor: GREEN,
    backgroundColor: '#fff',
  },
  /** The discount panel, tinted so it reads as an adjustment to the line. */
  discPanel: {
    backgroundColor: Brand.dangerSurface,
    borderRadius: Spacing.three,
    padding: Spacing.three,
    gap: Spacing.two,
  },
  discHead: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  discTitle: { color: Brand.danger, flex: 1, fontSize: 13 },
  discToggle: {
    flexDirection: 'row',
    borderRadius: Spacing.four,
    overflow: 'hidden',
    backgroundColor: 'rgba(127,127,127,0.15)',
    padding: 2,
  },
  /**
   * 40x30 each. Small enough to sit on the panel header, large enough to hit
   * outdoors one-handed — the two options being close together is what turns a
   * fifty-rupee discount into fifty percent.
   */
  discToggleBtn: {
    width: 40,
    height: 30,
    borderRadius: Spacing.four,
    alignItems: 'center',
    justifyContent: 'center',
  },
  discToggleText: { fontSize: 15, fontWeight: '800' },
  discFields: { flexDirection: 'row', gap: Spacing.two },
  discField: {
    flex: 1,
    borderRadius: Spacing.two,
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.two,
    gap: 2,
  },
  discFieldLabel: { fontSize: 10 },
  discFieldInput: { fontSize: 16, padding: 0, height: 24 },
  discFieldValue: { fontSize: 16, height: 24, fontWeight: '700' },
  /** The deduction, said once more in the discount panel's own colour. */
  discOff: { color: Brand.danger, fontWeight: '800', textAlign: 'right' },
  /** What this line comes to, on its own green band. */
  netBand: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: Brand.primarySurface,
    borderRadius: Spacing.two,
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.two,
  },
  netLabel: { color: GREEN },
  netValue: { color: GREEN, fontSize: 16 },
  // ----- The bill -----
  dateRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.three,
  },
  billCard: {
    backgroundColor: '#fff',
    borderRadius: Spacing.three,
    borderWidth: 1,
    padding: Spacing.three,
    marginTop: Spacing.two,
    gap: Spacing.three,
  },
  billRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  gstBox: { borderRadius: Spacing.two, padding: Spacing.two, gap: 4 },
  gstHead: { flexDirection: 'row', alignItems: 'center', gap: 5, marginBottom: 2 },
  gstRow: { flexDirection: 'row', alignItems: 'center' },
  gstCell: { flex: 1, fontSize: 11 },
  gstCellRight: { textAlign: 'right' },
  gstHeadCell: { fontSize: 10, textTransform: 'uppercase' },
  gstTotalRow: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(127,127,127,0.4)',
    paddingTop: 5,
    marginTop: 2,
  },
  payableBand: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    backgroundColor: Brand.primarySurface,
    borderRadius: Spacing.three,
    padding: Spacing.three,
  },
  payableLabel: { color: GREEN, fontWeight: '700' },
  payableValue: { color: GREEN, fontSize: 24, fontWeight: '800' },
  payablePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#fff',
    borderRadius: Spacing.four,
    paddingHorizontal: Spacing.three,
    paddingVertical: 6,
  },
  payablePillText: { color: GREEN, fontWeight: '700', fontSize: 11 },
  body: { paddingHorizontal: Spacing.four, paddingBottom: Spacing.six, paddingTop: Spacing.two },
  fieldLabel: { marginTop: Spacing.three },
  input: {
    borderRadius: Spacing.two,
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.three,
    fontSize: 16,
    marginTop: Spacing.one,
  },
  notes: { minHeight: 72, textAlignVertical: 'top' },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two, marginTop: Spacing.three },
  chip: { paddingHorizontal: Spacing.three, paddingVertical: Spacing.two, borderRadius: Spacing.five },
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    borderRadius: Spacing.three,
    paddingHorizontal: Spacing.three,
    marginTop: Spacing.three,
  },
  searchInput: { flex: 1, paddingVertical: Spacing.three, fontSize: 15 },
  pastCard: { width: 108, borderRadius: Spacing.three, padding: Spacing.two },
  pastTop: { alignItems: 'center' },
  pastImg: {
    width: '100%',
    height: 56,
    borderRadius: Spacing.two,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  pastImgInner: { width: '100%', height: '100%' },
  pastTimes: {
    position: 'absolute',
    top: 3,
    right: 3,
    paddingHorizontal: 5,
    borderRadius: Spacing.five,
    backgroundColor: GREEN,
  },
  pastTimesText: { color: '#fff', fontWeight: '700', fontSize: 11 },
  pastName: { fontWeight: '600', marginTop: Spacing.one, lineHeight: 15 },
  pastMeta: { fontSize: 11 },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.three,
    marginTop: Spacing.three,
  },
  card: { borderRadius: Spacing.three, padding: Spacing.two, gap: 2 },
  /** The photo's own well: taller than before, and a neutral ground so a
   *  product shot on white does not float on the card's tint. */
  cardImgWrap: {
    width: '100%',
    height: 118,
    borderRadius: Spacing.two,
    marginBottom: Spacing.two,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  cardImg: { width: '100%', height: '100%' },
  cardName: { fontSize: 13, lineHeight: 17 },
  cardMeta: { fontSize: 11, lineHeight: 14, marginTop: 1 },
  /** Bottom-right of the picture, where the thumb lands. */
  overlay: { position: 'absolute', right: 6, bottom: 6, alignItems: 'flex-end' },
  addText: { color: GREEN, fontWeight: '800', letterSpacing: 0.3 },
  addSub: { fontSize: 10, lineHeight: 12, color: GREEN, fontWeight: '600' },
  /** Two or more sizes of one product are in: the card sends you back to the sheet. */
  heldBtn: {
    alignItems: 'center',
    borderRadius: Spacing.two,
    paddingHorizontal: Spacing.three,
    paddingVertical: 5,
    backgroundColor: GREEN,
  },
  heldText: { color: '#fff', fontWeight: '800' },
  stepWrap: { alignItems: 'center', gap: 3 },
  stepCount: { color: '#fff', minWidth: 20, textAlign: 'center' },
  stepSize: {
    borderRadius: Spacing.one,
    paddingHorizontal: 6,
    paddingVertical: 1,
    backgroundColor: '#fff',
  },
  stepSizeText: { fontSize: 10, lineHeight: 12, fontWeight: '800', color: GREEN },
  priceRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.one, marginTop: Spacing.two },
  /** The price as a badge, first thing under the picture. */
  pricePill: {
    borderRadius: Spacing.one,
    paddingHorizontal: Spacing.two,
    paddingVertical: 2,
    backgroundColor: GREEN,
  },
  pricePillText: { color: '#fff', fontWeight: '800', fontSize: 14, lineHeight: 18 },
  onwards: { fontSize: 11 },
  sheetHead: { flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.three },
  sheetThumb: {
    width: 64,
    height: 64,
    borderRadius: Spacing.two,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetClose: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.06)',
  },
  /** One size, one row: thumbnail, size and price, its own ADD. */
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
    borderWidth: 1.5,
    borderRadius: Spacing.three,
    padding: Spacing.two,
    marginBottom: Spacing.two,
  },
  optionImg: {
    width: 56,
    height: 56,
    borderRadius: Spacing.two,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  optionPrice: { fontSize: 16, fontWeight: '800', lineHeight: 20 },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', justifyContent: 'flex-end' },
  sheet: {
    borderTopLeftRadius: Spacing.five,
    borderTopRightRadius: Spacing.five,
    padding: Spacing.four,
    paddingBottom: Spacing.five,
  },
  sheetHandle: {
    width: 40,
    height: 4,
    borderRadius: 2,
    backgroundColor: 'rgba(0,0,0,0.15)',
    alignSelf: 'center',
    marginBottom: Spacing.three,
  },
  forRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: Spacing.one,
    marginTop: Spacing.two,
  },
  forChip: {
    borderRadius: Spacing.one,
    paddingHorizontal: Spacing.two,
    paddingVertical: 2,
    backgroundColor: Brand.primarySurface,
  },
  forChipText: { fontSize: 11, fontWeight: '700', color: GREEN },
  sheetDone: {
    marginTop: Spacing.three,
    borderRadius: Spacing.three,
    paddingVertical: Spacing.three,
    alignItems: 'center',
    backgroundColor: GREEN,
  },
  cardBottom: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: Spacing.two,
  },
  addBtn: {
    alignItems: 'center',
    borderWidth: 1.5,
    borderColor: GREEN,
    borderRadius: Spacing.two,
    paddingHorizontal: Spacing.three,
    paddingVertical: 5,
    backgroundColor: '#fff',
  },
  stepper: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: Spacing.two,
    backgroundColor: GREEN,
  },
  stepBtn: { paddingHorizontal: Spacing.two, paddingVertical: Spacing.one },
  cartBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.four,
    paddingVertical: Spacing.three,
  },
  cartCta: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  confirmHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: Spacing.one,
  },
  followUp: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    padding: Spacing.three,
    borderRadius: Spacing.three,
    marginTop: Spacing.three,
  },
  photoRow: { flexDirection: 'row', gap: Spacing.two, marginTop: Spacing.three },
  photoBtn: {
    height: 104,
    borderRadius: Spacing.three,
    borderWidth: 1.5,
    borderStyle: 'dashed',
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.one,
  },
  photo: {
    width: '100%',
    height: 104,
    borderRadius: Spacing.three,
    backgroundColor: '#d8d8d8', // shows through only while the file is decoding
  },
  retake: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    borderBottomLeftRadius: Spacing.three,
    borderBottomRightRadius: Spacing.three,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.one,
    paddingVertical: Spacing.one,
    backgroundColor: 'rgba(0,0,0,0.45)',
  },
  error: { color: Brand.danger, marginTop: Spacing.two },
  // ----- Payment method -----
  payRow: { flexDirection: 'row', gap: Spacing.two, marginTop: Spacing.one },
  payOption: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    paddingVertical: Spacing.three,
    paddingHorizontal: Spacing.three,
    borderRadius: Spacing.three,
    borderWidth: 1.5,
  },
  radio: { width: 20, height: 20, borderRadius: 10, borderWidth: 2, alignItems: 'center', justifyContent: 'center' },
  radioDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: GREEN },
  showQrBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.two,
    marginTop: Spacing.two,
    paddingVertical: Spacing.two,
    borderRadius: Spacing.three,
    borderWidth: 1.5,
    borderColor: GREEN,
    backgroundColor: GREEN_SURFACE,
  },
  qrBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', alignItems: 'center', justifyContent: 'center', padding: Spacing.four },
  qrCard: { width: '100%', maxWidth: 420, borderRadius: Spacing.four, padding: Spacing.four, gap: Spacing.three },
  qrHead: { flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.three },
  qrImage: { width: '100%', aspectRatio: 3 / 4, borderRadius: Spacing.three },
  saveBtn: {
    backgroundColor: GREEN,
    borderRadius: Spacing.three,
    paddingVertical: Spacing.four,
    alignItems: 'center',
    marginTop: Spacing.five,
  },
  /** Sits between the last item and the bill, dashed so it reads as a slot
   *  waiting to be filled rather than another product already in the basket. */
  addMoreBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.two,
    paddingVertical: Spacing.three,
    borderRadius: Spacing.three,
    borderWidth: 1.5,
    borderStyle: 'dashed',
    borderColor: `${GREEN}66`,
    backgroundColor: Brand.primarySurface,
  },
});
