#!/bin/bash
# Copies WordPress into place (official entrypoint), then installs and configures the store on first boot.
set -e
# Railway can start the container with an extra Apache MPM enabled; keep only prefork (needed by mod_php).
rm -f /etc/apache2/mods-enabled/mpm_event.* /etc/apache2/mods-enabled/mpm_worker.*
[ -e /etc/apache2/mods-enabled/mpm_prefork.load ] || a2enmod mpm_prefork >/dev/null
cd /var/www/html
# Theme, plugin and WooCommerce come from the image on every deploy (uploads live on the volume).
mkdir -p wp-content/uploads && chown www-data:www-data wp-content/uploads
(
  set +e
  sleep 3
  WP="wp --allow-root --path=/var/www/html"
  for i in $(seq 1 30); do $WP db check >/dev/null 2>&1 && break; sleep 3; done
  for d in themes/lb-aminos plugins/lb-aminos-store plugins/woocommerce mu-plugins; do
    rm -rf "wp-content/$d"; cp -a "/usr/src/wordpress/wp-content/$d" "wp-content/$d"
  done
  if ! $WP core is-installed 2>/dev/null; then
    $WP core install --url="${WP_HOME}" --title="LB Aminos" --admin_user="${WP_ADMIN_USER:-lbadmin}" \
      --admin_password="${WP_ADMIN_PASSWORD}" --admin_email="${WP_ADMIN_EMAIL:-antwest2727@gmail.com}" --skip-email
    $WP option update blogdescription "Long Beach's local hub for top-quality research peptides"
    $WP option update timezone_string "America/Los_Angeles"
    $WP rewrite structure '/%postname%/'
    $WP plugin delete akismet hello >/dev/null 2>&1
    FIRST=1
  fi
  # Keep the admin password in sync with the Railway variable, so changing it there takes effect on the next deploy.
  if [ -n "${WP_ADMIN_PASSWORD}" ]; then
    $WP user update "${WP_ADMIN_USER:-lbadmin}" --user_pass="${WP_ADMIN_PASSWORD}" --skip-email >/dev/null 2>&1 && echo "[lba-boot] admin password synced"
  fi
  $WP option update home "${WP_HOME}" >/dev/null; $WP option update siteurl "${WP_HOME}" >/dev/null
  $WP plugin activate woocommerce lb-aminos-store >/dev/null
  $WP theme activate lb-aminos >/dev/null
  $WP eval 'lba_env_settings();'
  if [ -n "$FIRST" ] || [ "${LBA_RERUN_SETUP}" = "true" ]; then
    $WP eval 'if ( class_exists("WC_Install") ) { WC_Install::install(); }'
    $WP eval 'delete_transient("_wc_activation_redirect"); update_option("woocommerce_onboarding_profile", array("skipped"=>true)); echo lba_run_setup();'
  fi
  $WP rewrite flush >/dev/null
  echo "[lba-boot] store ready"
) &
exec docker-entrypoint.sh "$@"
