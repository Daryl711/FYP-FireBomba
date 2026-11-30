import React, { useEffect, useState } from 'react';
import { Keyboard } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import AppNavigator from './src/navigation/AppNavigator';
import { AppProvider, useApp } from './src/context/AppContext';
import TutorialOverlay from './src/components/TutorialOverlay';
import { TutorialProvider } from './src/components/TutorialTarget';

// The tutorial opens right after typing a password or OTP. Its window shrinks
// around the keyboard while the app behind it doesn't, so the boxes land in
// the wrong place. Track the keyboard so the tour can wait for it to close.
function useKeyboardVisible() {
    const [visible, setVisible] = useState(() => Keyboard.isVisible?.() ?? false);
    useEffect(() => {
        const show = Keyboard.addListener('keyboardDidShow', () => setVisible(true));
        const hide = Keyboard.addListener('keyboardDidHide', () => setVisible(false));
        return () => {
            show.remove();
            hide.remove();
        };
    }, []);
    return visible;
}

// Renders the navigator plus the global first-launch tutorial overlay.
// Kept as a child of AppProvider so it can read tutorial state from context.
function AppContent() {
    const { tutorialVisible, closeTutorial, awaitingAssignment, roomAssignment } =
        useApp();
    const keyboardVisible = useKeyboardVisible();
    useEffect(() => {
        if (tutorialVisible && keyboardVisible) Keyboard.dismiss();
    }, [tutorialVisible, keyboardVisible]);
    return (
        <TutorialProvider>
            <AppNavigator />
            {/* The walkthrough points at the main tabs, which the waiting
                screen doesn't have; it shows once a room is assigned. It also
                waits for the first room check (roomAssignment === null), or it
                would flash over the splash before "unassigned" comes back.
                It also waits for the sign-in keyboard to close. */}
            <TutorialOverlay
                visible={
                    tutorialVisible &&
                    roomAssignment !== null &&
                    !awaitingAssignment &&
                    !keyboardVisible
                }
                onClose={closeTutorial}
            />
        </TutorialProvider>
    );
}

export default function App() {
    return (
        <SafeAreaProvider>
            <AppProvider>
                <AppContent />
            </AppProvider>
        </SafeAreaProvider>
    );
}
