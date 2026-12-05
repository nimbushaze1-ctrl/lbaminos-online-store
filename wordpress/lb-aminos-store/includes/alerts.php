<?php
/**
 * New-order alerts: ntfy phone push, Telegram, and an extra email.
 * Each channel that is filled in under LB Aminos gets the alert; failures are retried by WP-Cron.
 */
defined( 'ABSPATH' ) || exit;

function lba_alert_message( $order ) {
	$lines = array();
	foreach ( $order->get_items() as $item ) {
		$lines[] = '• ' . $item->get_name() . ' × ' . $item->get_quantity();
	}
	$total = html_entity_decode( wp_strip_all_tags( wc_price( $order->get_total() ) ), ENT_QUOTES, 'UTF-8' );
	$pay   = $order->get_payment_method_title();
	$ship  = $order->get_shipping_method();
	$addr  = implode( ', ', array_filter( array( $order->get_shipping_address_1() ? $order->get_shipping_address_1() : $order->get_billing_address_1(), $order->get_shipping_city() ? $order->get_shipping_city() : $order->get_billing_city() ) ) );
	$who   = implode( ' · ', array_filter( array( $order->get_formatted_billing_full_name(), $order->get_billing_phone(), $order->get_billing_email() ) ) );
	$next  = 'lba_card' === $order->get_payment_method() ? 'Next: paste a Stripe link into the order.' : 'Next: watch for ' . $pay . ' with memo ' . lba_memo_code( $order ) . '.';
	$body  = implode( "\n", array_filter( array(
		lba_memo_code( $order ),
		implode( "\n", $lines ),
		'Total ' . $total . ' · pay by ' . $pay,
		$ship . ( $addr && false === stripos( $ship, 'pickup' ) ? ' → ' . $addr : '' ),
		$who,
		$next,
		$order->get_edit_order_url(),
	) ) );
	return array( 'New order! ' . $total . ' · ' . $pay, $body );
}

/** Sends to every configured channel. Returns list of channels that failed. */
function lba_send_alert( $title, $body, $only = null ) {
	$failed = array();
	$topic  = trim( (string) lba_opt( 'ntfy_topic' ) );
	if ( $topic && ( ! $only || in_array( 'ntfy', $only, true ) ) ) {
		$server = untrailingslashit( lba_opt( 'ntfy_server' ) ? lba_opt( 'ntfy_server' ) : 'https://ntfy.sh' );
		$r      = wp_remote_post( $server . '/' . rawurlencode( $topic ), array(
			'timeout' => 8,
			'headers' => array( 'Title' => preg_replace( '/[^\x20-\x7E]/', '', $title ), 'Priority' => 'urgent', 'Tags' => 'moneybag' ),
			'body'    => $body,
		) );
		if ( is_wp_error( $r ) || wp_remote_retrieve_response_code( $r ) >= 300 ) {
			$failed[] = 'ntfy';
		}
	}
	$token = trim( (string) lba_opt( 'tg_token' ) );
	$chat  = trim( (string) lba_opt( 'tg_chat' ) );
	if ( $token && $chat && ( ! $only || in_array( 'telegram', $only, true ) ) ) {
		$r = wp_remote_post( 'https://api.telegram.org/bot' . $token . '/sendMessage', array(
			'timeout' => 8,
			'body'    => array( 'chat_id' => $chat, 'text' => $title . "\n" . $body, 'disable_web_page_preview' => 'true' ),
		) );
		if ( is_wp_error( $r ) || wp_remote_retrieve_response_code( $r ) >= 300 ) {
			$failed[] = 'telegram';
		}
	}
	$email = lba_opt( 'alert_email' );
	if ( $email && is_email( $email ) && ( ! $only || in_array( 'email', $only, true ) ) ) {
		if ( ! wp_mail( $email, $title, $body ) ) {
			$failed[] = 'email';
		}
	}
	return $failed;
}

function lba_alert_order( $order_id ) {
	$order = wc_get_order( $order_id );
	if ( ! $order || $order->get_meta( '_lba_alerted' ) ) {
		return;
	}
	$order->update_meta_data( '_lba_alerted', current_time( 'mysql' ) );
	$order->save();
	list( $title, $body ) = lba_alert_message( $order );
	$failed = lba_send_alert( $title, $body );
	if ( $failed ) {
		$order->add_order_note( 'Order alert failed on: ' . implode( ', ', $failed ) . '. Retrying in 2 minutes.' );
		wp_schedule_single_event( time() + 120, 'lba_retry_alert', array( $order_id, $failed, 1 ) );
	}
}
add_action( 'woocommerce_checkout_order_processed', 'lba_alert_order', 20 );
add_action( 'woocommerce_store_api_checkout_order_processed', function ( $order ) {
	lba_alert_order( $order->get_id() );
} );

add_action( 'lba_retry_alert', function ( $order_id, $channels, $attempt ) {
	$order = wc_get_order( $order_id );
	if ( ! $order ) {
		return;
	}
	list( $title, $body ) = lba_alert_message( $order );
	$failed = lba_send_alert( $title, $body, $channels );
	if ( $failed && $attempt < 5 ) {
		wp_schedule_single_event( time() + 120 * ( $attempt + 1 ), 'lba_retry_alert', array( $order_id, $failed, $attempt + 1 ) );
	} elseif ( $failed ) {
		$order->add_order_note( 'Order alert gave up on: ' . implode( ', ', $failed ) . '.' );
	}
}, 10, 3 );

add_action( 'admin_post_lba_test_alert', function () {
	if ( ! current_user_can( 'manage_options' ) ) {
		wp_die( 'Not allowed.' );
	}
	check_admin_referer( 'lba_test_alert' );
	$failed = lba_send_alert( 'Test alert from LB Aminos', 'If you can read this, new-order alerts work.' );
	$msg    = $failed ? 'Test alert failed on: ' . implode( ', ', $failed ) . '.' : 'Test alert sent. Check your phone.';
	wp_safe_redirect( add_query_arg( 'lba_setup', rawurlencode( $msg ), admin_url( 'admin.php?page=lb-aminos' ) ) );
	exit;
} );
