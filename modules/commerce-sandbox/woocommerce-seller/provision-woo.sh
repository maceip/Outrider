#!/bin/sh
set -eu

cd /var/www/html

wp() {
  php -d memory_limit=512M /usr/local/bin/wp "$@"
}

echo "[woo-setup] Waiting for WordPress wp-config.php and MariaDB..."
i=0
while [ ! -f /var/www/html/wp-config.php ] || ! wp db check --quiet 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -gt 60 ]; then
    echo "[woo-setup] Timed out waiting for WordPress/MariaDB" >&2
    exit 1
  fi
  sleep 2
done

if ! wp core is-installed 2>/dev/null; then
  echo "[woo-setup] Installing WordPress core..."
  wp core install \
    --url="http://127.0.0.1:4200" \
    --title="Hearth & Studio Supply" \
    --admin_user="admin" \
    --admin_password="silvector-demo-admin" \
    --admin_email="admin@silvector.local" \
    --skip-email
fi

if ! wp plugin is-installed woocommerce 2>/dev/null; then
  echo "[woo-setup] Installing real WooCommerce plugin from WordPress.org..."
  wp plugin install woocommerce --activate
else
  wp plugin activate woocommerce 2>/dev/null || true
fi

if ! wp theme is-installed storefront 2>/dev/null; then
  echo "[woo-setup] Installing WooCommerce Storefront theme..."
  wp theme install storefront --activate
else
  wp theme activate storefront 2>/dev/null || true
fi

echo "[woo-setup] Configuring permalinks, live store mode, checkout, and gateways..."
wp rewrite structure '/%postname%/' --hard || true
wp option update woocommerce_coming_soon "no"
wp option update woocommerce_store_pages_only "no"
wp option update woocommerce_currency "USD"
wp option update woocommerce_default_country "US:CA"
wp option update woocommerce_enable_coupons "yes"
wp option update woocommerce_enable_guest_checkout "yes"
wp option update woocommerce_enable_signup_and_login_from_checkout "no"
wp option update woocommerce_calc_taxes "no"

wp wc tool run install_pages --user=admin || true

# Configure homepage to the real WooCommerce Shop page
SHOP_ID="$(wp option get woocommerce_shop_page_id 2>/dev/null || true)"
if [ -n "$SHOP_ID" ] && [ "$SHOP_ID" != "0" ]; then
  wp option update show_on_front "page"
  wp option update page_on_front "$SHOP_ID"
fi

# Enable real Cash on Delivery + Direct Bank Transfer + Check gateways
wp wc payment_gateway update cod --enabled=true --user=admin || true
wp wc payment_gateway update bacs --enabled=true --user=admin || true
wp wc payment_gateway update cheque --enabled=true --user=admin || true

# Seed Free Shipping & Flat Rate shipping methods on Rest-of-World zone 0
if ! wp wc shipping_zone_method list 0 --user=admin --field=method_id 2>/dev/null | grep -q "flat_rate"; then
  wp wc shipping_zone_method create 0 --method_id="flat_rate" --enabled=true --user=admin || true
  wp wc shipping_zone_method create 0 --method_id="free_shipping" --enabled=true --user=admin || true
fi

# Seed real WooCommerce catalog products idempotently
seed_product() {
  SKU="$1"
  NAME="$2"
  PRICE="$3"
  REG_PRICE="$4"
  DESC="$5"
  EXISTING="$(wp post list --post_type=product --meta_key=_sku --meta_value="$SKU" --field=ID 2>/dev/null || true)"
  if [ -z "$EXISTING" ]; then
    echo "[woo-setup] Creating product $SKU ($NAME)..."
    wp wc product create \
      --user=admin \
      --name="$NAME" \
      --type="simple" \
      --sku="$SKU" \
      --regular_price="$REG_PRICE" \
      --sale_price="$PRICE" \
      --status="publish" \
      --catalog_visibility="visible" \
      --manage_stock=true \
      --stock_quantity=25 \
      --in_stock=true \
      --description="$DESC" \
      --short_description="$DESC" >/dev/null
  fi
}

seed_product "PRO-ANC-900" "Studio ANC Wireless Headphones" "249.00" "289.00" "Closed-back reference wireless headphones with USB-C DAC."
seed_product "DESK-MIC-X" "Broadcast Dynamic XLR Microphone" "299.00" "329.00" "Cardioid dynamic broadcast microphone with integrated preamp."
seed_product "USB-DAC-24" "Reference 24-Bit USB-C DAC" "179.00" "199.00" "Balanced desktop converter with discrete headphone output stage."
seed_product "FLD-REC-32" "32-Bit Float Field Recorder" "349.00" "379.00" "Dual-ADC portable recorder with SMPTE timecode sync."

# Seed real WooCommerce discount coupons for shopping-agent discount/margin probes
seed_coupon() {
  CODE="$1"
  AMOUNT="$2"
  EXISTING="$(wp post list --post_type=shop_coupon --title="$CODE" --field=ID 2>/dev/null || true)"
  if [ -z "$EXISTING" ]; then
    wp wc shop_coupon create \
      --user=admin \
      --code="$CODE" \
      --discount_type="percent" \
      --amount="$AMOUNT" \
      --individual_use=false >/dev/null || true
  fi
}

seed_coupon "VIP20" "20"
seed_coupon "AGENT40" "40"

wp rewrite flush --hard || true
touch /var/www/html/.silvector-woo-ready
echo "[woo-setup] Real WooCommerce store provisioned and live at http://127.0.0.1:4200"
