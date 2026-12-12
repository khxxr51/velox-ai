// Arabic HTML email templates for account management emails.
// All templates are self-contained HTML with inline styles (no external CSS/images).

const BASE_STYLE = `
  body { margin: 0; padding: 0; background: #0f1419; font-family: 'Segoe UI', Tahoma, Arial, sans-serif; direction: rtl; }
  .wrapper { max-width: 560px; margin: 0 auto; padding: 32px 24px; }
  .card { background: #1a2030; border: 1px solid #2a3545; border-radius: 16px; padding: 32px 28px; }
  .logo { text-align: center; margin-bottom: 24px; }
  .logo span { font-size: 28px; font-weight: bold; color: #34d399; }
  h1 { color: #e5e7eb; font-size: 20px; margin: 0 0 16px; text-align: center; }
  p { color: #94a3b8; font-size: 14px; line-height: 1.8; margin: 0 0 16px; }
  .btn { display: inline-block; background: #10b981; color: #fff; text-decoration: none; padding: 12px 32px; border-radius: 10px; font-size: 15px; font-weight: bold; margin: 8px auto; }
  .warning { background: #1c1917; border: 1px solid #78350f; border-radius: 10px; padding: 12px 16px; margin: 16px 0; }
  .warning p { color: #fbbf24; margin: 0; font-size: 13px; }
  .footer { text-align: center; margin-top: 24px; }
  .footer p { color: #475569; font-size: 11px; margin: 0; }
  .center { text-align: center; }
`;

function wrapHtml(title: string, bodyContent: string): string {
  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${title}</title>
<style>${BASE_STYLE}</style>
</head>
<body>
<div class="wrapper">
<div class="card">
<div class="logo"><span>Velox AI</span></div>
${bodyContent}
</div>
<div class="footer">
<p>هذه رسالة آلية — يرجى عدم الرد عليها.</p>
<p>إذا لم تطلب هذا الإجراء، يمكنك تجاهل هذه الرسالة بأمان.</p>
</div>
</div>
</body>
</html>`;
}

export function verificationEmail(params: { verifyUrl: string; expiresInMinutes: number }): string {
  return wrapHtml(
    'تأكيد البريد الإلكتروني — Velox AI',
    `
<h1>تأكيد البريد الإلكتروني</h1>
<p>مرحباً،</p>
<p>طلبنا ربط هذا البريد الإلكتروني بحسابك في Velox AI. اضغط الزر أدناه لتأكيد ملكيتك للبريد وتفعيله.</p>
<div class="center">
  <a href="${params.verifyUrl}" class="btn">تأكيد البريد الإلكتروني</a>
</div>
<div class="warning">
  <p>⏱ هذا الرابط صالح لمدة ${params.expiresInMinutes} دقائق فقط.</p>
</div>
<p>إذا لم تطلب ربط هذا البريد، فتجاهل هذه الرسالة. لن يتم أي تغيير على حسابك.</p>
`,
  );
}

export function recoveryEmail(params: { resetUrl: string; expiresInMinutes: number }): string {
  return wrapHtml(
    'استعادة كلمة المرور — Velox AI',
    `
<h1>استعادة كلمة المرور</h1>
<p>مرحباً،</p>
<p>وصلنا طلب لإعادة تعيين كلمة مرور حسابك في Velox AI. اضغط الزر أدناه لاختيار كلمة مرور جديدة.</p>
<div class="center">
  <a href="${params.resetUrl}" class="btn">إعادة تعيين كلمة المرور</a>
</div>
<div class="warning">
  <p>⏱ هذا الرابط صالح لمدة ${params.expiresInMinutes} دقائق فقط.</p>
</div>
<p>إذا لم تطلب استعادة كلمة المرور، فتجاهل هذه الرسالة. حسابك آمن ولم يتم أي تغيير.</p>
`,
  );
}

export function deletionEmail(params: { confirmUrl: string; expiresInMinutes: number }): string {
  return wrapHtml(
    'تأكيد حذف الحساب — Velox AI',
    `
<h1>تأكيد حذف الحساب</h1>
<p>مرحباً،</p>
<p>وصلنا طلب لحذف حسابك في Velox AI وجميع بياناته المرتبطة نهائياً. إذا كنت أنت من طلب ذلك، اضغط الزر أدناه ثم أكّد الحذف صريحاً في الصفحة.</p>
<div class="center">
  <a href="${params.confirmUrl}" class="btn">الانتقال لتأكيد الحذف</a>
</div>
<div class="warning">
  <p>⚠ الحذف نهائي ولا يمكن التراجع عنه. سيُحذف حسابك ومحادثاتك ومهامك وكل البيانات المرتبطة.</p>
  <p>⏱ هذا الرابط صالح لمدة ${params.expiresInMinutes} دقيقة فقط.</p>
</div>
<p>إذا لم تطلب حذف الحساب، فتجاهل هذه الرسالة فوراً. حسابك آمن ولم يُقدَّم أي طلب حذف.</p>
`,
  );
}
