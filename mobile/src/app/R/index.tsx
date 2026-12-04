import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { router } from 'expo-router';
import * as Linking from 'expo-linking';
import { Button, Text } from 'react-native-paper';
import tw from '@/tw';

/** The request in a website link: https://<site>/R#<request> (Android App Links). */
const requestFromUrl = (url: string | null) => {
  const m = url?.match(/\/R\/?#([0-9A-Za-z]+)$/);
  return m ? m[1] : null;
};

/**
 * A QR code from the website opens the app here (the request is after "#",
 * which expo-router leaves out of the route): hand it to the request screen.
 */
export default function RequestLink() {
  const url = Linking.useURL();
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    const token = requestFromUrl(url);
    if (token) router.replace(`/R/${token}`);
    else if (url) setMissing(true);
  }, [url]);

  return (
    <View style={tw`flex-1 items-center justify-center p-6`}>
      <Text variant="bodyMedium" style={tw`text-center mb-4`}>
        {missing ? 'This link has no request in it. Scan the QR code on the website again.' : 'Opening the request…'}
      </Text>
      {missing && <Button onPress={() => router.replace('/')}>Go to Passport</Button>}
    </View>
  );
}
