<?php
/**
 * Railway hosting glue for LB Aminos:
 *  - HTTPS behind Railway's proxy
 *  - Old lbaminos.com links redirect to the WordPress pages
 *  - Optional: send WordPress/WooCommerce email through Resend (RESEND_API_KEY + RESEND_FROM)
 */
defined( 'ABSPATH' ) || exit;

// Old site URLs -> new pages.
add_action( 'template_redirect', function () {
	if ( ! is_404() ) {
		return;
	}
	$path = trim( (string) wp_parse_url( $_SERVER['REQUEST_URI'] ?? '', PHP_URL_PATH ), '/' );
	$map  = array(
		'pickup'   => 'local-pickup',
		'track'    => 'my-account',
		'help'     => 'contact',
		'admin'    => 'wp-admin',
		'lab-box'  => 'shop',
		'research' => 'shop',
	);
	if ( preg_match( '#^p/([a-z0-9-]+)$#', $path, $m ) ) {
		wp_safe_redirect( home_url( '/product/' . $m[1] . '/' ), 301 );
		exit;
	}
	if ( preg_match( '#^(legal|learn)/([a-z0-9-]+)$#', $path, $m ) ) {
		wp_safe_redirect( home_url( '/' . $m[2] . '/' ), 301 );
		exit;
	}
	if ( isset( $map[ $path ] ) ) {
		wp_safe_redirect( 'wp-admin' === $map[ $path ] ? admin_url() : home_url( '/' . $map[ $path ] . '/' ), 301 );
		exit;
	}
} );

// Email through Resend's HTTP API (Railway has no mail server).
add_filter( 'pre_wp_mail', function ( $null, $atts ) {
	$key  = getenv( 'RESEND_API_KEY' );
	$from = getenv( 'RESEND_FROM' );
	if ( ! $key || ! $from ) {
		return $null;
	}
	$to      = is_array( $atts['to'] ) ? $atts['to'] : explode( ',', $atts['to'] );
	$headers = is_array( $atts['headers'] ) ? $atts['headers'] : explode( "\n", (string) $atts['headers'] );
	$html    = false;
	$reply   = '';
	foreach ( $headers as $h ) {
		if ( stripos( $h, 'content-type:' ) === 0 && stripos( $h, 'text/html' ) !== false ) {
			$html = true;
		}
		if ( stripos( $h, 'reply-to:' ) === 0 ) {
			$reply = trim( substr( $h, 9 ) );
		}
	}
	$body = array( 'from' => $from, 'to' => array_map( 'trim', $to ), 'subject' => $atts['subject'] );
	$body[ $html ? 'html' : 'text' ] = $atts['message'];
	if ( $reply ) {
		$body['reply_to'] = $reply;
	}
	$r  = wp_remote_post( 'https://api.resend.com/emails', array(
		'timeout' => 10,
		'headers' => array( 'Authorization' => 'Bearer ' . $key, 'Content-Type' => 'application/json' ),
		'body'    => wp_json_encode( $body ),
	) );
	$ok = ! is_wp_error( $r ) && wp_remote_retrieve_response_code( $r ) < 300;
	if ( ! $ok ) {
		do_action( 'wp_mail_failed', new WP_Error( 'resend', is_wp_error( $r ) ? $r->get_error_message() : wp_remote_retrieve_body( $r ) ) );
	}
	return $ok;
}, 10, 2 );
