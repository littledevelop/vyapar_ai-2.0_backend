import { Router, type Request, type Response } from "express";
import {
  createOpenAIClient,
  getAssistantErrorResponse,
  getOpenAIModel,
} from "../services/openai.js";
import { requireAuth } from "../middleware/auth.js";

const router = Router();

type TransactionKind = "SALE" | "PURCHASE" | "EXPENSE";
type SpeechLanguage = "en-IN" | "hi-IN" | "gu-IN";

type VoiceDraft = {
  kind: TransactionKind | null;
  amount: number | null;
  description: string;
  date: string | null;
  productName: string | null;
  quantity: number | null;
  clarification: string;
};

type MonthlyTotals = {
  month: string;
  sales: number;
  purchases: number;
  expenses: number;
  netProfit: number;
};

type InventorySummary = {
  name: string;
  stock: number;
  unit: string;
  lowStockAt: number;
};

type ProductPerformanceSummary = {
  name: string;
  quantitySold: number;
  salesRevenue: number;
  grossProfit: number | null;
  unitCost: number | null;
  salePrice: number | null;
};

type BusinessSnapshot = {
  cashFlow: {
    period: "day" | "week" | "month";
    received: number;
    paid: number;
    closingCash: number;
  };
  bankFlow: {
    received: number;
    paid: number;
  };
  totals: {
    sales: number;
    purchases: number;
    expenses: number;
    netProfit: number;
    transactionCount: number;
  };
  monthly: MonthlyTotals[];
  inventory: InventorySummary[];
  productPerformance: ProductPerformanceSummary[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isSpeechLanguage(value: unknown): value is SpeechLanguage {
  return value === "en-IN" || value === "hi-IN" || value === "gu-IN";
}

function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function normalizeVoiceDraft(value: unknown): VoiceDraft {
  if (!isRecord(value)) {
    throw new Error("The voice parser returned an invalid draft.");
  }
  return {
    kind:
      value.kind === "SALE" ||
        value.kind === "PURCHASE" ||
        value.kind === "EXPENSE"
        ? value.kind
        : null,
    amount:
      typeof value.amount === "number" &&
        Number.isFinite(value.amount) &&
        value.amount > 0
        ? value.amount
        : null,
    description:
      typeof value.description === "string"
        ? value.description.trim().slice(0, 200)
        : "",
    date:
      typeof value.date === "string" && isDate(value.date)
        ? value.date
        : null,
    productName:
      typeof value.productName === "string"
        ? value.productName.trim().slice(0, 120) || null
        : null,
    quantity:
      typeof value.quantity === "number" &&
        Number.isFinite(value.quantity) &&
        value.quantity > 0
        ? value.quantity
        : null,
    clarification:
      typeof value.clarification === "string"
        ? value.clarification.trim().slice(0, 300)
        : "",
  };
}

function normalizeSnapshot(value: unknown): BusinessSnapshot | null {
  if (!isRecord(value) || !isRecord(value.totals)) return null;
  const totals = value.totals;
  const validNonNegative = (number: unknown): number is number =>
    typeof number === "number" && Number.isFinite(number) && number >= 0;
  const validFinite = (number: unknown): number is number =>
    typeof number === "number" && Number.isFinite(number);

  if (
    !validNonNegative(totals.sales) ||
    !validNonNegative(totals.purchases) ||
    !validNonNegative(totals.expenses) ||
    !validFinite(totals.netProfit) ||
    !Number.isInteger(totals.transactionCount) ||
    Number(totals.transactionCount) < 0 ||
    !Array.isArray(value.monthly) ||
    value.monthly.length > 12 ||
    !Array.isArray(value.inventory) ||
    value.inventory.length > 100 ||
    !Array.isArray(value.productPerformance) ||
    value.productPerformance.length > 50
  ) {
    return null;
  }

  const monthly: MonthlyTotals[] = [];
  for (const month of value.monthly) {
    if (
      !isRecord(month) ||
      typeof month.month !== "string" ||
      !/^\d{4}-\d{2}$/.test(month.month) ||
      !validNonNegative(month.sales) ||
      !validNonNegative(month.purchases) ||
      !validNonNegative(month.expenses) ||
      !validFinite(month.netProfit)
    ) {
      return null;
    }
    monthly.push({
      month: month.month,
      sales: month.sales,
      purchases: month.purchases,
      expenses: month.expenses,
      netProfit: month.netProfit,
    });
  }

  const inventory: InventorySummary[] = [];
  for (const product of value.inventory) {
    if (
      !isRecord(product) ||
      typeof product.name !== "string" ||
      product.name.trim().length === 0 ||
      product.name.length > 120 ||
      !validFinite(product.stock) ||
      typeof product.unit !== "string" ||
      product.unit.length > 30 ||
      !validNonNegative(product.lowStockAt)
    ) {
      return null;
    }
    inventory.push({
      name: product.name.trim(),
      stock: product.stock,
      unit: product.unit,
      lowStockAt: product.lowStockAt,
    });
  }

  const productPerformance: ProductPerformanceSummary[] = [];
  for (const product of value.productPerformance) {
    if (
      !isRecord(product) ||
      typeof product.name !== "string" ||
      product.name.trim().length === 0 ||
      product.name.length > 120 ||
      !validNonNegative(product.quantitySold) ||
      !validNonNegative(product.salesRevenue) ||
      (product.grossProfit !== undefined &&
        product.grossProfit !== null &&
        !validFinite(product.grossProfit)) ||
      (product.unitCost !== undefined &&
        product.unitCost !== null &&
        !validNonNegative(product.unitCost)) ||
      (product.salePrice !== undefined &&
        product.salePrice !== null &&
        !validNonNegative(product.salePrice))
    ) {
      return null;
    }
    productPerformance.push({
      name: product.name.trim(),
      quantitySold: product.quantitySold,
      salesRevenue: product.salesRevenue,
      grossProfit:
        typeof product.grossProfit === "number" ? product.grossProfit : null,
      unitCost:
        typeof product.unitCost === "number" ? product.unitCost : null,
      salePrice:
        typeof product.salePrice === "number" ? product.salePrice : null,
    });
  }

  const cashFlow = isRecord(value.cashFlow) ? value.cashFlow : {};
  const bankFlow = isRecord(value.bankFlow) ? value.bankFlow : {};
  const normalizedCashFlow: BusinessSnapshot["cashFlow"] = {
    period:
      cashFlow.period === "week"
        ? "week"
        : cashFlow.period === "month"
        ? cashFlow.period
        : "day",
    received: validNonNegative(cashFlow.received) ? cashFlow.received : 0,
    paid: validNonNegative(cashFlow.paid) ? cashFlow.paid : 0,
    closingCash: validFinite(cashFlow.closingCash) ? cashFlow.closingCash : 0,
  };
  const normalizedBankFlow = {
    received: validNonNegative(bankFlow.received) ? bankFlow.received : 0,
    paid: validNonNegative(bankFlow.paid) ? bankFlow.paid : 0,
  };

  return {
    cashFlow: normalizedCashFlow,
    bankFlow: normalizedBankFlow,
    totals: {
      sales: totals.sales,
      purchases: totals.purchases,
      expenses: totals.expenses,
      netProfit: totals.netProfit,
      transactionCount: Number(totals.transactionCount),
    },
    monthly,
    inventory,
    productPerformance,
  };
}


function parseVoiceLocally(
  transcript: string,
  products: string[]
): VoiceDraft {
  // Convert Gujarati and Hindi digits into English digits.
  const normalized = transcript
    .replace(/[૦-૯]/g, (digit) =>
      String("૦૧૨૩૪૫૬૭૮૯".indexOf(digit))
    )
    .replace(/[०-९]/g, (digit) =>
      String("०१२३४५६७८९".indexOf(digit))
    )
    .toLowerCase();

  let kind: TransactionKind | null = null;

  // Sale keywords
  if (
  /\b(sale|sales|sold|sell)\b|વેચ્યું|વેચાયું|વેચાણ|વેચી|vechyu|vechay|vechan|vechi|बेचा|बेची|बिक्री|बेच/.test(normalized)
) {
  kind = "SALE";
}
  // Purchase keywords
  else if (
    /\b(purchase|purchased|bought|buy)\b|ખરીદ્યું|ખરીદી|ખરીદ|खरीदा|खरीदी|खरीद/.test(normalized)
  ) {
    kind = "PURCHASE";
  }
  // Expense keywords
  else if (
    /\b(expense|spent|paid|rent|electricity)\b|ખર્ચ|ચૂકવ્યા|ચૂકવ્યું|खर्च|भुगतान|दिया/.test(normalized)
  ) {
    kind = "EXPENSE";
  }

  // Prefer a number associated with a currency word or symbol.
  const amountMatch = normalized.match(
    /(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d{1,2})?)|([\d,]+(?:\.\d{1,2})?)\s*(?:rupees?|rup(?:ee|iya)s?|રૂપિયા|રૂપિયાનું|રૂપિયાનું|रुपये|रुपया|रु\.?)/i
  );

  let amount: number | null = null;

  if (amountMatch) {
    const rawAmount = amountMatch[1] || amountMatch[2];
    const parsed = Number(rawAmount.replace(/,/g, ""));
    if (Number.isFinite(parsed) && parsed > 0) {
      amount = parsed;
    }
  } else {
    // Fallback: use a number only when there is exactly one.
    const numbers = normalized.match(/\b\d+(?:\.\d{1,2})?\b/g) || [];
    if (numbers.length === 1) {
      const parsed = Number(numbers[0]);
      if (Number.isFinite(parsed) && parsed > 0) {
        amount = parsed;
      }
    }
  }

  const matchedProduct = products.find((product) =>
    normalized.includes(product.toLowerCase())
  );

  const clarificationParts: string[] = [];

  if (!kind) {
    clarificationParts.push(
      "Please clarify whether this is a sale, purchase, or expense."
    );
  }

  if (amount === null) {
    clarificationParts.push("Please provide the transaction amount.");
  }

  return {
    kind,
    amount,
    description: transcript.trim().slice(0, 200),
    date: null,
    productName: matchedProduct || null,
    quantity: null,
    clarification: clarificationParts.join(" "),
  };
}

router.post(
  "/voice-transaction",
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    const body: unknown = req.body;

    if (!isRecord(body)) {
      res.status(400).json({
        success: false,
        message: "Voice request is invalid.",
      });
      return;
    }

    const transcript =
      typeof body.transcript === "string" ? body.transcript.trim() : "";

    const products = Array.isArray(body.products) ? body.products : [];

    if (
      transcript.length === 0 ||
      transcript.length > 2_000 ||
      !isSpeechLanguage(body.language) ||
      products.length > 50 ||
      !products.every(
        (product) =>
          typeof product === "string" &&
          product.trim().length > 0 &&
          product.length <= 120
      )
    ) {
      res.status(400).json({
        success: false,
        message: "Transcript, language, or product list is invalid.",
      });
      return;
    }

    try {
      const draft = parseVoiceLocally(
        transcript,
        products as string[]
      );

      res.json({
        success: true,
        data: normalizeVoiceDraft(draft),
      });
    } catch (error) {
      console.error("Local voice parsing failed:", error);

      res.status(500).json({
        success: false,
        message: "Unable to prepare the transaction draft.",
      });
    }
  }
);



router.post(
  "/business-health",
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    const body: unknown = req.body;

    if (!isRecord(body)) {
      res.status(400).json({
        success: false,
        message: "Business question is invalid.",
      });
      return;
    }

    const question =
      typeof body.question === "string" ? body.question.trim() : "";
    const language = body.language;
    const snapshot = normalizeSnapshot(body.snapshot);

    if (
      !question ||
      question.length > 800 ||
      (language !== "EN" && language !== "HI" && language !== "GU") ||
      !snapshot
    ) {
      res.status(400).json({
        success: false,
        message: "Question or business summary is invalid.",
      });
      return;
    }

    const money = (amount: number) =>
      `₹${amount.toLocaleString("en-IN", {
        maximumFractionDigits: 2,
      })}`;

    const lowStock = snapshot.inventory.filter(
      (p) => p.stock <= p.lowStockAt
    );

    const latestMonth = snapshot.monthly.at(-1);
    const previousMonth =
      snapshot.monthly.length > 1
        ? snapshot.monthly[snapshot.monthly.length - 2]
        : null;

    const q = question.toLowerCase();
    const asksStock = /stock|inventory|स्टॉक|माल|જથ્થો|સ્ટોક/.test(q);
    const mentionedProduct = snapshot.productPerformance.find((product) =>
      q.includes(product.name.toLowerCase()),
    );
    const asksProduct =
      /product|book|item|best.sell|top.sell|કિતાબ|ચોપડી|પ્રોડક્ટ|વધારે વેચ|उत्पाद|ज्यादा बिक|किताब|पुस्तक/.test(q) ||
      Boolean(mentionedProduct);
    const bestProduct =
      mentionedProduct ??
      [...snapshot.productPerformance].sort(
        (a, b) => b.quantitySold - a.quantitySold,
      )[0];
    const asksMonth = /month|monthly|trend|महिना|महीने|મહિનો|માસિક/.test(q);
    const asksProfit = /profit|નફો|मुनाफा|लाभ/.test(q);
    const asksExpense = /expense|खर्च|ખર્ચ/.test(q);
    const asksPurchase = /purchase|ખરીદી|खरीद/.test(q);
    const asksSale = /sale|sales|revenue|વેચાણ|बिक्री|सेल/.test(q);
    const asksBank = /bank|statement|બેંક|બેન્ક|बैंक/.test(q);
    const asksCashFlow =
      /cash flow|money in|money out|रोकड़|नकद प्रवाह|રોકડ પ્રવાહ/.test(q);
    const cashFlowNet = snapshot.cashFlow.received - snapshot.cashFlow.paid;
    const bankFlowNet = snapshot.bankFlow.received - snapshot.bankFlow.paid;

    let answer = "";

    if (language === "GU") {
      if (asksStock) {
        answer = lowStock.length
          ? `ઓછા સ્ટોકવાળા ઉત્પાદનો: ${lowStock.map((p) => `${p.name} (${p.stock} ${p.unit})`).join(", ")}. કૃપા કરીને નવો સ્ટોક ખરીદો.`
          : `હાલમાં કોઈ ઉત્પાદન ઓછા સ્ટોકમાં નથી. કુલ ${snapshot.inventory.length} ઉત્પાદનોની માહિતી ઉપલબ્ધ છે.`;
      } else if (asksProduct) {
        answer = bestProduct
          ? `${bestProduct.name}: ખરીદીનો સરેરાશ ખર્ચ ${bestProduct.unitCost === null ? "નોંધાયો નથી" : `${money(bestProduct.unitCost)} પ્રતિ યુનિટ`}, સૂચિત વેચાણ ભાવ ${bestProduct.salePrice === null ? "સેટ નથી" : `${money(bestProduct.salePrice)} પ્રતિ યુનિટ`}. ${bestProduct.quantitySold} યુનિટ વેચાયા અને કુલ વેચાણ ${money(bestProduct.salesRevenue)} થયું.${bestProduct.grossProfit === null ? " ખરીદીનો ખર્ચ નોંધાયો નથી, તેથી નફો ગણાવી શકાયો નથી." : ` અંદાજિત ગ્રોસ નફો ${money(bestProduct.grossProfit)} છે.`}`
          : "હજુ સુધી ઉત્પાદન સાથે જોડાયેલ વેચાણ ઉપલબ્ધ નથી.";
      } else if (asksMonth) {
        answer = latestMonth
          ? `તાજેતરનો મહિનો ${latestMonth.month}: વેચાણ ${money(latestMonth.sales)}, ખરીદી ${money(latestMonth.purchases)}, ખર્ચ ${money(latestMonth.expenses)}, અને અંદાજિત રોકડ-આધારિત પરિણામ ${money(latestMonth.netProfit)}.`
          : "માસિક માહિતી ઉપલબ્ધ નથી.";
        if (previousMonth && latestMonth) {
          answer += ` અગાઉના મહિના (${previousMonth.month}) નું અંદાજિત પરિણામ ${money(previousMonth.netProfit)} હતું.`;
        }
      } else if (asksBank) {
        answer = `અપલોડ કરેલા બેંક સ્ટેટમેન્ટ મુજબ કુલ આવક ${money(snapshot.bankFlow.received)} અને કુલ જાવક ${money(snapshot.bankFlow.paid)} છે. નેટ બેંક હલનચલન ${money(bankFlowNet)} છે. ટ્રાન્સફર કેશ ફ્લોમાં રહે છે; વર્ગીકૃત વેચાણ, ખરીદી અથવા ખર્ચ જ નાણાકીય વિશ્લેષણમાં જાય છે.`;
      } else if (asksCashFlow) {
        answer = `${snapshot.cashFlow.period} માટે મળેલી રકમ ${money(snapshot.cashFlow.received)}, ચૂકવેલી રકમ ${money(snapshot.cashFlow.paid)} અને અંદાજિત બંધ રોકડ ${money(snapshot.cashFlow.closingCash)} છે. નેટ હલનચલન ${money(cashFlowNet)} છે.`;
      } else if (asksProfit) {
        answer = `કુલ વેચાણ ${money(snapshot.totals.sales)}, ખરીદી ${money(snapshot.totals.purchases)}, ખર્ચ ${money(snapshot.totals.expenses)} અને અંદાજિત રોકડ-આધારિત પરિણામ ${money(snapshot.totals.netProfit)} છે. ખરીદીની રકમ તરત બાદ થાય છે; સ્ટોકનું મૂલ્યાંકન થતું નથી.`;
      } else if (asksExpense) {
        answer = `કુલ નોંધાયેલ ખર્ચ ${money(snapshot.totals.expenses)} છે.`;
      } else if (asksPurchase) {
        answer = `કુલ નોંધાયેલ ખરીદી ${money(snapshot.totals.purchases)} છે.`;
      } else if (asksSale) {
        answer = `કુલ નોંધાયેલ વેચાણ ${money(snapshot.totals.sales)} છે.`;
      } else {
        answer = `તમારા વ્યવસાયમાં ${snapshot.totals.transactionCount} ટ્રાન્ઝેક્શન નોંધાયા છે. કુલ વેચાણ ${money(snapshot.totals.sales)}, ખરીદી ${money(snapshot.totals.purchases)}, ખર્ચ ${money(snapshot.totals.expenses)} અને અંદાજિત રોકડ-આધારિત પરિણામ ${money(snapshot.totals.netProfit)} છે. ખરીદી તરત બાદ થાય છે; સ્ટોકનું મૂલ્યાંકન થતું નથી.`;
      }
    } else if (language === "HI") {
      if (asksStock) {
        answer = lowStock.length
          ? `कम स्टॉक वाले प्रोडक्ट: ${lowStock.map((p) => `${p.name} (${p.stock} ${p.unit})`).join(", ")}। नया स्टॉक खरीदने पर विचार करें।`
          : `अभी कोई प्रोडक्ट कम स्टॉक में नहीं है। कुल ${snapshot.inventory.length} प्रोडक्ट की जानकारी उपलब्ध है।`;
      } else if (asksProduct) {
        answer = bestProduct
          ? `${bestProduct.name}: औसत खरीद लागत ${bestProduct.unitCost === null ? "दर्ज नहीं" : `${money(bestProduct.unitCost)} प्रति यूनिट`}, तय बिक्री मूल्य ${bestProduct.salePrice === null ? "सेट नहीं" : `${money(bestProduct.salePrice)} प्रति यूनिट`}. ${bestProduct.quantitySold} यूनिट बिकीं और कुल बिक्री ${money(bestProduct.salesRevenue)} हुई।${bestProduct.grossProfit === null ? " खरीद लागत दर्ज नहीं है, इसलिए लाभ नहीं निकाला जा सका।" : ` अनुमानित सकल लाभ ${money(bestProduct.grossProfit)} है।`}`
          : "अभी किसी प्रोडक्ट से जुड़ी बिक्री उपलब्ध नहीं है।";
      } else if (asksMonth) {
        answer = latestMonth
          ? `नवीनतम महीना ${latestMonth.month}: बिक्री ${money(latestMonth.sales)}, खरीद ${money(latestMonth.purchases)}, खर्च ${money(latestMonth.expenses)}, अनुमानित नकद-आधारित परिणाम ${money(latestMonth.netProfit)}।`
          : "मासिक जानकारी उपलब्ध नहीं है।";
        if (previousMonth && latestMonth) {
          answer += ` पिछले महीने (${previousMonth.month}) का अनुमानित परिणाम ${money(previousMonth.netProfit)} था।`;
        }
      } else if (asksBank) {
        answer = `अपलोड किए गए बैंक स्टेटमेंट में कुल पैसा आया ${money(snapshot.bankFlow.received)} और कुल पैसा गया ${money(snapshot.bankFlow.paid)}। नेट बैंक मूवमेंट ${money(bankFlowNet)} है। ट्रांसफर केवल कैश फ्लो में रहता है; वित्तीय विश्लेषण में वही बिक्री, खरीद या खर्च जाता है जिसे वर्गीकृत किया गया है।`;
      } else if (asksCashFlow) {
        answer = `${snapshot.cashFlow.period} में पैसा आया ${money(snapshot.cashFlow.received)}, पैसा गया ${money(snapshot.cashFlow.paid)} और अनुमानित बंद नकद ${money(snapshot.cashFlow.closingCash)} है। नेट मूवमेंट ${money(cashFlowNet)} है।`;
      } else if (asksProfit) {
        answer = `कुल बिक्री ${money(snapshot.totals.sales)}, खरीद ${money(snapshot.totals.purchases)}, खर्च ${money(snapshot.totals.expenses)} और अनुमानित नकद-आधारित परिणाम ${money(snapshot.totals.netProfit)} है। खरीद को दर्ज होते ही घटाया जाता है; स्टॉक का मूल्यांकन शामिल नहीं है।`;
      } else if (asksExpense) {
        answer = `कुल दर्ज खर्च ${money(snapshot.totals.expenses)} है।`;
      } else if (asksPurchase) {
        answer = `कुल दर्ज खरीद ${money(snapshot.totals.purchases)} है।`;
      } else if (asksSale) {
        answer = `कुल दर्ज बिक्री ${money(snapshot.totals.sales)} है।`;
      } else {
        answer = `आपके व्यवसाय में ${snapshot.totals.transactionCount} ट्रांजैक्शन दर्ज हैं। कुल बिक्री ${money(snapshot.totals.sales)}, खरीद ${money(snapshot.totals.purchases)}, खर्च ${money(snapshot.totals.expenses)} और अनुमानित नकद-आधारित परिणाम ${money(snapshot.totals.netProfit)} है। खरीद को दर्ज होते ही घटाया जाता है; स्टॉक का मूल्यांकन शामिल नहीं है।`;
      }
    } else {
      if (asksStock) {
        answer = lowStock.length
          ? `Low-stock products: ${lowStock.map((p) => `${p.name} (${p.stock} ${p.unit})`).join(", ")}. Consider restocking these items.`
          : `No products are currently below their reorder level. Inventory contains ${snapshot.inventory.length} products.`;
      } else if (asksProduct) {
        answer = bestProduct
          ? `${bestProduct.name}: average purchase cost ${bestProduct.unitCost === null ? "not recorded" : `${money(bestProduct.unitCost)} per unit`}, default selling price ${bestProduct.salePrice === null ? "not set" : `${money(bestProduct.salePrice)} per unit`}. ${bestProduct.quantitySold} units sold for ${money(bestProduct.salesRevenue)}.${bestProduct.grossProfit === null ? " Purchase cost was not recorded, so gross profit is unavailable." : ` Estimated gross profit is ${money(bestProduct.grossProfit)}.`}`
          : "No product-linked sales are available yet.";
      } else if (asksMonth) {
        answer = latestMonth
          ? `Latest month (${latestMonth.month}): sales ${money(latestMonth.sales)}, purchases ${money(latestMonth.purchases)}, expenses ${money(latestMonth.expenses)}, and estimated cash-basis result ${money(latestMonth.netProfit)}.`
          : "Monthly information is not available.";
        if (previousMonth && latestMonth) {
          answer += ` Previous month (${previousMonth.month}) estimated result was ${money(previousMonth.netProfit)}.`;
        }
      } else if (asksBank) {
        answer = `The uploaded bank statement shows ${money(snapshot.bankFlow.received)} received and ${money(snapshot.bankFlow.paid)} paid, for a net bank movement of ${money(bankFlowNet)}. Transfers remain cash-flow-only; only rows classified as sale, purchase, or expense affect financial analytics.`;
      } else if (asksCashFlow) {
        answer = `For this ${snapshot.cashFlow.period}, money received is ${money(snapshot.cashFlow.received)}, money paid is ${money(snapshot.cashFlow.paid)}, and estimated closing cash is ${money(snapshot.cashFlow.closingCash)}. Net movement is ${money(cashFlowNet)}.`;
      } else if (asksProfit) {
        answer = `Total sales: ${money(snapshot.totals.sales)}. Purchases: ${money(snapshot.totals.purchases)}. Expenses: ${money(snapshot.totals.expenses)}. Estimated cash-basis result: ${money(snapshot.totals.netProfit)}. Purchases are deducted when recorded; inventory value is not calculated.`;
      } else if (asksExpense) {
        answer = `Total recorded expenses are ${money(snapshot.totals.expenses)}.`;
      } else if (asksPurchase) {
        answer = `Total recorded purchases are ${money(snapshot.totals.purchases)}.`;
      } else if (asksSale) {
        answer = `Total recorded sales are ${money(snapshot.totals.sales)}.`;
      } else {
        answer = `Your business has ${snapshot.totals.transactionCount} recorded transactions. Sales: ${money(snapshot.totals.sales)}, purchases: ${money(snapshot.totals.purchases)}, expenses: ${money(snapshot.totals.expenses)}, and estimated cash-basis result: ${money(snapshot.totals.netProfit)}. Purchases are deducted when recorded; inventory value is not calculated.`;
      }
    }

    res.json({
      success: true,
      data: { answer: answer.slice(0, 2000) },
    });
  }
);

export default router;
